/** The window's part of the settings mailed to yourself (#94; the core's is
 *  `settings_file.rs`): which of its options travel, read and written by their keys, and the
 *  message that carries them. Window sizes, the folder last open and the like are this
 *  computer's own and stay out; so do account and folder ids (they differ between installs). */

import { api, errorMessage, type SettingsSaved } from '../api';
import { fmtNum } from './format';
import { newMessageToSelf } from './compose';

/** The options that travel. All JSON (`savePref`). */
export const SETTINGS_KEYS: string[] = [
  'ui.theme',
  'ui.showSenderAddress',
  'ui.showRecipientAddresses',
  'ui.pinFavorites',
  'ui.senderPictureLevel',
  'ui.senderPictureLast',
  'ui.keyPreset',
  'ui.keys',
  'ui.threaded',
  'ui.listSort',
  'ui.senderPane',
  'ui.conversationScope',
  'ui.includeTrash',
  'ui.searchScope',
  'ui.searchIn',
  'ui.searchTrash',
  'ui.favoriteFolders',
  'ui.savedSearches',
  'notify.newMail',
  'notify.whileInUse',
  'notify.details',
  'updates.auto',
  'ai.model',
];

/** The options as they are here (those set). */
export function currentUiSettings(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SETTINGS_KEYS) {
    try {
      const raw = localStorage.getItem(key);
      if (raw != null) out[key] = JSON.parse(raw);
    } catch {
      /* not JSON: left out */
    }
  }
  return out;
}

/** Take on imported options: the file's, those it hasn't back to their defaults. */
export function takeUiSettings(ui: Record<string, unknown>): void {
  for (const key of SETTINGS_KEYS) {
    if (key in ui) localStorage.setItem(key, JSON.stringify(ui[key]));
    else localStorage.removeItem(key);
  }
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The message's text: what it is, what it holds (a copy filed away says so), how to use it. */
export function settingsMessageHtml(sum: SettingsSaved['summary']): string {
  const count = (n: number, one: string) => `${fmtNum(n)} ${n === 1 ? one : `${one}s`}`;
  const accounts = sum.accounts.map((a) => `<li>${esc(a)}</li>`).join('');
  return (
    '<p>These are my Email settings, attached: my accounts (without their passwords), signatures, tags, picture rules and options.</p>' +
    `<p>${sum.accounts.length === 1 ? 'The account' : `The ${fmtNum(sum.accounts.length)} accounts`}:</p><ul>${accounts}</ul>` +
    `<p>And ${count(sum.signatures, 'signature')}, ${count(sum.tags, 'tag')} and ${count(sum.pictureRules, 'picture rule')}.</p>` +
    '<p>To use them on another computer, add the account this message is in, open it there, and choose <b>Import these settings…</b> above it.</p>'
  );
}

/** Settings › General › Send settings to myself…: a new message to the first account's address
 *  with the settings attached, for the user to send (and file). Error: why not. */
export async function sendSettingsToMyself(): Promise<string | null> {
  try {
    const accounts = await api.listAccounts();
    const from = accounts.find((a) => a.sharedOf == null);
    if (!from) return 'Add an account first: the settings go to your own address.';
    const saved = await api.settingsFile(currentUiSettings());
    const files = await api.fileInfo([saved.path]);
    await newMessageToSelf(from.id, 'Email settings', settingsMessageHtml(saved.summary), files);
    return null;
  } catch (e) {
    return errorMessage(e);
  }
}

/** "Made on Dec 7, 2026" for the preview. */
export function madeLabel(ms: number): string {
  return ms > 0 ? `Saved ${new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}` : '';
}

export function accountsLabel(n: number): string {
  return n === 1 ? '1 account' : `${fmtNum(n)} accounts`;
}
