/** The window's part of the settings mailed to yourself (#94; the core's is
 *  `settings_file.rs`): which of its options travel, read and written by their keys, and the
 *  message that carries them. Window sizes, the folder last open and the like are this
 *  computer's own and stay out; so do account and folder ids (they differ between installs). */

import { api, errorMessage, type SettingsSaved } from '../api';
import { intlLocale, parts, t } from '../locales';
import { newMessageToSelf } from './compose';

/** The options that travel. All JSON (`savePref`). */
export const SETTINGS_KEYS: string[] = [
  'ui.theme',
  'ui.language',
  'ui.showSenderAddress',
  'ui.showRecipientAddresses',
  'ui.pinFavorites',
  'ui.swipeOn',
  'ui.swipeLeft',
  'ui.swipeRight',
  'ui.senderPictureLevel',
  'ui.senderPictureLast',
  'ui.keyPreset',
  'ui.keys',
  'ui.threaded',
  'ui.listSort',
  'ui.searchSort',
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
  'send.undoSeconds',
  'send.chatEnter',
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

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The message's text: what it is, what it holds (a copy filed away says so), how to use it. */
export function settingsMessageHtml(sum: SettingsSaved['summary']): string {
  const p = (s: string) => `<p>${esc(s)}</p>`;
  const accounts = sum.accounts.map((a) => `<li>${esc(a)}</li>`).join('');
  const button = `<b>${esc(t('settingsTransfer.banner.import'))}</b>`;
  return (
    p(t('settingsTransfer.message.intro')) +
    p(t('settingsTransfer.message.accounts', { count: sum.accounts.length })) +
    `<ul>${accounts}</ul>` +
    p(
      t('settingsTransfer.message.rest', {
        signatures: t('settingsTransfer.message.signatures', { count: sum.signatures }),
        tags: t('settingsTransfer.message.tags', { count: sum.tags }),
        rules: t('settingsTransfer.message.rules', { count: sum.pictureRules }),
      }),
    ) +
    `<p>${parts('settingsTransfer.message.howTo', { button: { html: button } })
      .map((x) => (typeof x === 'string' ? esc(x) : x.html))
      .join('')}</p>`
  );
}

/** Settings › General › Send settings to myself…: a new message to the first account's address
 *  with the settings attached, for the user to send (and file). Error: why not. */
export async function sendSettingsToMyself(): Promise<string | null> {
  try {
    const accounts = await api.listAccounts();
    const from = accounts.find((a) => a.sharedOf == null);
    if (!from) return t('settingsTransfer.send.noAccount');
    const saved = await api.settingsFile(currentUiSettings());
    const files = await api.fileInfo([saved.path]);
    await newMessageToSelf(from.id, t('settingsTransfer.name'), settingsMessageHtml(saved.summary), files);
    return null;
  } catch (e) {
    return errorMessage(e);
  }
}

/** "Saved Dec 7, 2026" for the bar above the message. */
export function madeLabel(ms: number): string {
  return ms > 0 ? t('settingsTransfer.banner.saved', { date: new Date(ms).toLocaleDateString(intlLocale, { year: 'numeric', month: 'short', day: 'numeric' }) }) : '';
}
