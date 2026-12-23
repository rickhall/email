import { createSignal } from 'solid-js';
import { api, type GoogleStatus } from '../api';
import { reloadCards } from './addressBook';
import { onChanged, tellChanged } from './settings';

// Google Contacts (crate::gcontacts): which accounts are linked, and syncing them — when the
// address book opens, after a change to one of their cards, and every quarter of an hour.

const [googleStatus, setGoogleStatus] = createSignal<GoogleStatus | null>(null);
export { googleStatus };

/** Fetch it again; after a change (`tell`: a link made or undone, the client set), the other
 *  windows too. */
export async function reloadGoogleStatus(tell = true): Promise<GoogleStatus | null> {
  const s = await api.googleStatus().catch(() => null);
  setGoogleStatus(s);
  if (tell) tellChanged('google');
  return s;
}
onChanged('google', () => void reloadGoogleStatus(false));

/** Whether Google sign-in (mail or contacts) can start: the user's own client, or the app's. */
export const googleReady = (s: GoogleStatus | null = googleStatus()) => !!(s?.clientId || s?.builtIn);

export const googleLink = (accountId: number) => googleStatus()?.links.find((l) => l.accountId === accountId) ?? null;
/** Whether an account's contacts are Outlook's, not Google's. */
export const isOutlook = (accountId: number | null | undefined) => accountId != null && googleLink(accountId)?.kind === 'outlook';
/** The most addresses and phone numbers an Outlook contact holds (as `ocontacts::too_many`). */
export const OUTLOOK_MAX = { emails: 3, phones: 5 };

let running: Promise<void> | null = null;
/** Sync (one account, or all linked), then show what came in. One at a time. */
export function syncGoogle(accountId?: number): Promise<void> {
  const go = async () => {
    const s = googleStatus() ?? (await reloadGoogleStatus(false));
    if (!s || s.links.length === 0) return;
    const changed = await api.googleSync(accountId ?? null).catch(() => false);
    if (changed) await reloadCards();
    // The other windows too: their groups, and when it was synced (Sync now is in Settings').
    await reloadGoogleStatus();
  };
  const mine: Promise<void> = (running ?? Promise.resolve()).then(go, go).finally(() => {
    // Only the last one queued clears it: one still waiting behind this keeps its place.
    if (running === mine) running = null;
  });
  running = mine;
  return mine;
}

/** After a card of a linked account is saved or deleted: send it soon (edits in a row, once
 * for each account edited). */
let soon: ReturnType<typeof setTimeout> | undefined;
const soonFor = new Set<number>();
export function syncGoogleSoon(accountId: number): void {
  soonFor.add(accountId);
  clearTimeout(soon);
  soon = setTimeout(() => {
    const ids = [...soonFor];
    soonFor.clear();
    for (const id of ids) void syncGoogle(id);
  }, 1500);
}

let timer: ReturnType<typeof setInterval> | undefined;
/** The main window keeps them in step every 15 minutes. */
export function startGoogleSync(): void {
  if (timer) return;
  void reloadGoogleStatus(false).then((s) => {
    if (s?.links.length) void syncGoogle();
  });
  timer = setInterval(() => void syncGoogle(), 15 * 60 * 1000);
}
