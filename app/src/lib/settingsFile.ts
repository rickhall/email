/** The window's part of the settings mailed to yourself (#94; the core's is
 *  `settings_file.rs`): which of its options travel, read and written by their keys, and the
 *  message that carries them. Window sizes, the folder last open and the like are this
 *  computer's own and stay out; so do account and folder ids (they differ between installs). */

import { api, errorMessage } from '../api';
import { fmtNum } from './format';
import { newMessageToSelf } from './compose';

/** The options that travel, with what the import's preview calls them. All JSON (`savePref`). */
export const SETTINGS_KEYS: Record<string, string> = {
  'ui.theme': 'Theme',
  'ui.showSenderAddress': 'Sender’s address',
  'ui.showRecipientAddresses': 'Recipients’ addresses',
  'ui.pinFavorites': 'Favorites kept at the top',
  'ui.senderPictureLevel': 'Sender pictures',
  'ui.senderPictureLast': 'Sender pictures',
  'ui.keyPreset': 'Keyboard shortcuts',
  'ui.keys': 'Keyboard shortcuts',
  'ui.threaded': 'Group by conversation',
  'ui.listSort': 'Sort by',
  'ui.senderPane': 'Sender pane',
  'ui.conversationScope': 'Conversations across folders',
  'ui.includeTrash': 'Conversations with Trash',
  'ui.searchScope': 'Search in',
  'ui.searchIn': 'Search matches in',
  'ui.searchTrash': 'Search Trash and Spam',
  'ui.favoriteFolders': 'Favorites',
  'ui.savedSearches': 'Saved searches',
  'notify.newMail': 'Notifications',
  'notify.whileInUse': 'Notifications',
  'notify.details': 'Notifications',
  'updates.auto': 'Automatic updates',
  'ai.model': 'Writing help model',
};

/** The options as they are here (those set). */
export function currentUiSettings(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(SETTINGS_KEYS)) {
    try {
      const raw = localStorage.getItem(key);
      if (raw != null) out[key] = JSON.parse(raw);
    } catch {
      /* not JSON: left out */
    }
  }
  return out;
}

/** Take on imported options (only the known ones). */
export function takeUiSettings(ui: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(ui)) {
    if (key in SETTINGS_KEYS) localStorage.setItem(key, JSON.stringify(value));
  }
}

/** The preview's names for the options that differ, each once. */
export function uiChangeNames(keys: string[]): string[] {
  return [...new Set(keys.map((k) => SETTINGS_KEYS[k]).filter((n): n is string => !!n))];
}

const MESSAGE_HTML =
  '<p>These are my Email settings: my accounts (without their passwords), signatures, tags, picture rules and options.</p>' +
  '<p>To use them on another computer, add the account this message is in, open it there, and choose <b>Import these settings…</b> above it.</p>';

/** Settings › General › Send settings to myself…: a new message to the first account's address
 *  with the settings attached, for the user to send (and file). Error: why not. */
export async function sendSettingsToMyself(): Promise<string | null> {
  try {
    const accounts = await api.listAccounts();
    const from = accounts.find((a) => a.sharedOf == null);
    if (!from) return 'Add an account first: the settings go to your own address.';
    const path = await api.settingsFile(currentUiSettings());
    const files = await api.fileInfo([path]);
    await newMessageToSelf(from.id, 'Email settings', MESSAGE_HTML, files);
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
