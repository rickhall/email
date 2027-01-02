import { createSignal } from 'solid-js';
import { api, errorMessage, type SettingsChange, type SettingsSyncAnswer, type SettingsSynced, type SettingsSyncMode } from '../api';
import { showToast } from '../components/Toast';
import { LANGUAGE_KEY, t } from '../locales';
import { accountDetailsChanged } from './accountDetails';
import { loadPref } from './format';
import { reloadIdentities } from './identities';
import { useLanguageNow } from './language';
import { onAnyChange, choiceChanged, takeSettings } from './settings';
import { SETTINGS_KEYS } from './settingsFile';
import { reloadSignatures } from './signatures';
import { refreshTags } from './tags';
import { reloadAccounts } from '../state';
import { broadcast, focusThisWindow, onBroadcast } from './windows';

// The settings kept in step between the user's computers (#146; the core's `settings_turn.rs`,
// `settings_sync.rs`): each saves them in a hidden folder of an account's mailbox, and takes on
// what the others saved, asks, or leaves it. The core does it a turn at a time, asked by the
// main window: once a minute, soon after a setting is changed, and when the user comes back to
// it. The window's own options (`SETTINGS_KEYS`) go along with each turn, and the ones changed
// elsewhere come back with it.

const EVERY_MS = 60_000;
/** After a change: a moment, for the next one (typing a signature's name, ticking boxes). */
const SOON_MS = 3000;
/** Back in the window: at once, unless it was just looked at. */
const BACK_MS = 15_000;

const [standing, setStandingSig] = createSignal<SettingsSynced | null>(null);
function setStanding(s: SettingsSynced): void {
  // (Nothing waiting anymore: the next changes aren't shown by themselves.)
  if (!s.offer) setReviewingSettings(false);
  setStandingSig(s);
}
const [reviewingSettings, setReviewingSettings] = createSignal(false);
export { reviewingSettings, setReviewingSettings };
/** How they stand (null until known). */
export { standing as settingsStanding };

/** The window's options as they are here, those not set as null: the core then knows an option
 *  that isn't set from one this version doesn't have. */
function options(): Record<string, unknown> {
  return Object.fromEntries(SETTINGS_KEYS.map((key) => [key, loadPref<unknown>(key, null)]));
}

/** What the core took on is shown: its lists are fetched again, here and in the other windows. */
async function showTaken(changes: SettingsChange[]): Promise<void> {
  await Promise.all([reloadAccounts(), reloadSignatures(), reloadIdentities(), refreshTags()]);
  accountDetailsChanged();
  const names: Record<string, string> = { domain_rules: 'domainRules', http_pictures: 'httpPictures', attachment_search: 'attachmentSearch' };
  for (const c of changes) if (c.kind === 'choice' && names[c.name]) choiceChanged(names[c.name]!);
}

let running: Promise<void> = Promise.resolve();
let lastTurn = 0;

/** A turn (with the user's `answer` to what's offered), after the one under way. */
function turn(answer?: SettingsSyncAnswer): Promise<SettingsSynced> {
  const next = running.then(async () => {
    lastTurn = Date.now();
    let sent = options();
    let s = await (answer ? api.settingsSyncAnswer(sent, answer) : api.settingsSync(sent, []));
    const taken = [...s.taken];
    const by = s.by;
    const first = { ...s, taken, by };
    // Its options are in use here before the core is told so; it may have more by then.
    for (let n = 0; n < 5; n++) {
      // One the user changed meanwhile stays: it's saved in the next turn, and what came for it
      // comes again after that.
      const here = options();
      const took = Object.keys(s.options).filter((key) => JSON.stringify(here[key]) === JSON.stringify(sent[key]));
      takeSettings(Object.fromEntries(took.map((key) => [key, s.options[key]])));
      if (s.taken.some((c) => c.kind !== 'option')) await showTaken(s.taken);
      if (!took.length) break;
      sent = options();
      s = await api.settingsSync(sent, took);
      taken.push(...s.taken);
    }
    setStanding(s);
    broadcast('settings-synced', {});
    return first;
  });
  running = next.then(
    () => {},
    () => {},
  );
  return next;
}

/** Changes taken on: said once, as the window may look or work otherwise now. */
function sayTaken(s: SettingsSynced, text: string): void {
  if (!s.taken.length) return;
  // The language is the one thing read as the windows start: not under someone writing.
  const language = LANGUAGE_KEY in s.options;
  showToast({
    kind: 'ok',
    text,
    ms: language ? 15_000 : undefined,
    action: language ? { label: t('settingsSync.useLanguage'), run: useLanguageNow } : undefined,
  });
}

async function byItself(): Promise<void> {
  try {
    const s = await turn();
    sayTaken(s, s.by ? t('settingsSync.appliedFrom', { computer: s.by }) : t('settingsSync.applied'));
  } catch (e) {
    console.warn('settings_sync', errorMessage(e));
  }
}

/** The user's answer to what save `save` offered: use it (with `accounts`, those to add), or
 *  stay as is. False: something else is there by now, and nothing was done. */
export async function answerSettings(save: string, take: boolean, accounts: string[]): Promise<boolean> {
  const s = await turn({ save, take, accounts });
  if (!s.answered) return standing()?.offer == null;
  const added = s.taken.filter((c) => c.kind === 'newAccount').length;
  sayTaken(s, t('settingsSync.used', { count: added }));
  return true;
}

/** Settings › General › Another computer: the account that keeps them (null: off), and what to
 *  do with those changed on another computer. */
export async function setSettingsSync(account: string | null, mode: SettingsSyncMode): Promise<void> {
  await api.setSettingsSync(account, mode);
  setStanding(await api.settingsSyncState());
  broadcast('settings-sync-set', {});
  if (driving) void byItself();
}

/** Show the changes that wait: in the main window, which takes them. */
export function reviewSettings(): void {
  if (driving) setReviewingSettings(standing()?.offer != null);
  else broadcast('settings-review', {});
}

let watching = false;
/** Any window, once: how they stand, now and after each turn. */
export function watchSettingsSync(): void {
  if (watching) return;
  watching = true;
  const ask = () => void api.settingsSyncState().then(setStanding, () => {});
  ask();
  onBroadcast('settings-synced', ask);
}

let driving = false;
/** The main window, once: take the turns. */
export function startSettingsSync(): void {
  if (driving) return;
  driving = true;
  watchSettingsSync();
  const on = () => standing()?.account != null;
  let soon: ReturnType<typeof setTimeout> | undefined;
  onAnyChange((key) => {
    if (!on() || (key != null && !SETTINGS_KEYS.includes(key))) return;
    clearTimeout(soon);
    soon = setTimeout(() => void byItself(), SOON_MS);
  });
  onBroadcast('settings-sync-set', () => void byItself());
  onBroadcast('settings-review', () => {
    focusThisWindow();
    reviewSettings();
  });
  window.addEventListener('focus', () => {
    if (on() && Date.now() - lastTurn > BACK_MS) void byItself();
  });
  setInterval(() => {
    if (on()) void byItself();
  }, EVERY_MS);
  // As the app starts: the accounts are only just connecting, so a moment later.
  setTimeout(() => void byItself(), SOON_MS);
}
