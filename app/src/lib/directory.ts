// A work account's company directory (crate::directory): coworkers found by name while you
// address mail from that account (Composer) and in the address book (lib/contactSources).
// Asked each time, never kept.

import { api, type Card, type DirectoryPerson } from '../api';
import { accounts } from '../state';
import { emptyCard } from './addressBook';
import { googleStatus } from './googleContacts';

/** The accounts whose directory is searched. */
export const directories = () => (googleStatus()?.directories ?? []).filter((d) => d.on).map((d) => d.accountId);

/** The directory asked when mail is addressed from this account: its own only (what's typed for
 *  another account doesn't go to the company's), for a shared mailbox the account it opens through. */
export function directoryFor(accountId: number): number | null {
  const a = accounts()?.find((x) => x.id === accountId);
  const id = a?.sharedOf ?? accountId;
  return directories().includes(id) ? id : null;
}

/** Whether what's typed is enough to ask: two letters, or one where a letter is a word. */
export const enough = (q: string) => q.trim().length >= 2 || /[^\u0000-\u024f]/.test(q.trim());

export const searchDirectory = (accountId: number, query: string, limit: number) => api.directorySearch(accountId, query.trim(), limit);

/** What a search failed with when Microsoft wants a new sign-in (for a second step, too). */
const SIGN_IN = 'sign-in-needed';
export const needsSignIn = (error: string): 'again' | 'step' | null => (error === SIGN_IN ? 'again' : error === `${SIGN_IN}:second-step` ? 'step' : null);

/** Whether someone found before still matches what's typed now, as the directory matches. */
export function stillMatches(p: DirectoryPerson, query: string): boolean {
  const q = query.trim().toLowerCase();
  const words = p.name.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return p.email.toLowerCase().startsWith(q) || q.split(/\s+/).every((w) => words.some((x) => x.startsWith(w)));
}

// In the address book they're shown as cards. Not contacts, though: their ids are below 0, the
// same one each time someone is found.
const ids = new Map<string, number>();
const from = new Map<number, number>();

export function directoryCard(accountId: number, p: DirectoryPerson): Card {
  const key = `${accountId}:${p.id}`;
  const id = ids.get(key) ?? -(ids.size + 1);
  ids.set(key, id);
  from.set(id, accountId);
  return { ...emptyCard(), id, name: p.name || p.email, first: p.first, last: p.last, emails: [p.email], emailLabels: ['work'] };
}

/** The account in whose directory a card was found (null: a contact). */
export const directoryOf = (cardId: number | undefined) => (cardId == null ? null : (from.get(cardId) ?? null));
