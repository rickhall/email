// Whose contacts the address book lists: everyone, a linked Google or Microsoft account's,
// one of its groups (as in Google Contacts; Outlook's categories), the ones kept only on this
// computer, or a work account's company directory, to search (lib/directory). Chosen in the
// sidebar while the address book is open (or, with the sidebar as a rail, on the rail), and
// kept between visits. With no account linked there's nothing to choose: the sidebar
// holds the address book's list instead, and the rail nothing.

import { createMemo, createRoot, createSignal } from 'solid-js';
import type { Card, ContactGroup } from '../api';
import { cards } from './addressBook';
import { accounts } from '../state';
import { directories } from './directory';
import { googleStatus } from './googleContacts';
import { t } from '../locales';

/** (A group's `id`: its account; null: one of the contacts kept only on this computer.) */
export type Source = { kind: 'all' } | { kind: 'local' } | { kind: 'account'; id: number } | { kind: 'group'; id: number | null; group: string } | { kind: 'directory'; id: number };

/** Google's own group for everyone saved there: it would only say the account again, so it isn't
 *  listed (Outlook has none). */
const MY_CONTACTS = 'contactGroups/myContacts';
export const STARRED = 'contactGroups/starred';
/** The starred among the contacts kept only here (as `store::LOCAL_STARRED`). */
export const LOCAL_STARRED = 'local/starred';
export const isStarred = (resource: string) => resource === STARRED || resource === LOCAL_STARRED;

export const sourceKey = (s: Source) =>
  s.kind === 'account' || s.kind === 'directory' ? `${s.kind}:${s.id}` : s.kind === 'group' ? `group:${s.id ?? 'local'}:${s.group}` : s.kind;

function sourceFrom(key: string | null): Source {
  const [kind, id, ...group] = (key ?? '').split(':');
  if (kind === 'local') return { kind: 'local' };
  if ((kind === 'account' || kind === 'directory') && id) return { kind, id: Number(id) };
  // (Chosen before it went: the account.)
  if (kind === 'group' && id && group.join(':') === MY_CONTACTS) return { kind: 'account', id: Number(id) };
  if (kind === 'group' && id && group.length) return { kind: 'group', id: id === 'local' ? null : Number(id), group: group.join(':') };
  return { kind: 'all' };
}

const KEY = 'contacts.source';
function saved(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

const [source, setSourceRaw] = createSignal<Source>(sourceFrom(saved()));

export function setSource(s: Source): void {
  setSourceRaw(s);
  try {
    localStorage.setItem(KEY, sourceKey(s));
  } catch {
    /* only a convenience */
  }
}

/** The accounts linked to their Google or Outlook contacts (with their groups, but not My Contacts), in the accounts' order. */
export const contactLinks = createRoot(() =>
  createMemo(() => {
    const place = (id: number) => accounts()?.findIndex((a) => a.id === id) ?? -1;
    return (googleStatus()?.links ?? []).map((l) => ({ ...l, groups: (l.groups ?? []).filter((g) => g.resource !== MY_CONTACTS) })).sort((a, b) => place(a.accountId) - place(b.accountId));
  }),
);
/** The groups of contacts kept only here, Starred first; none until one is made or someone's
 *  starred. (Then for as long as the window is open: taking the last star off moves nothing.) */
export const localGroups = createRoot(() => {
  const any = createMemo<boolean>((was) => was || (googleStatus()?.localGroups?.length ?? 0) > 0 || cards().some((c) => c.google == null && c.groups?.includes(LOCAL_STARRED)), false);
  return createMemo<ContactGroup[]>(() => (any() ? [{ resource: LOCAL_STARRED, name: t('addressBook.starred') }, ...(googleStatus()?.localGroups ?? [])] : []));
});
/** Whether there's more than everyone to choose from. */
export const sourcesToChoose = () => contactLinks().length > 0 || directories().length > 0 || localGroups().length > 0;

/** The source chosen, if it's still there (an account unlinked, a group deleted there, a directory turned off: all). */
export const where = createRoot(() =>
  createMemo<Source>(() => {
    const s = source();
    if (s.kind === 'directory' && !directories().includes(s.id)) return { kind: 'all' };
    if (s.kind === 'group' && s.id == null) return localGroups().some((g) => g.resource === s.group) ? s : { kind: 'all' };
    if (s.kind === 'account' || s.kind === 'group') {
      const l = contactLinks().find((x) => x.accountId === s.id);
      if (!l || (s.kind === 'group' && !(l.groups ?? []).some((g) => g.resource === s.group))) return { kind: 'all' };
    }
    return s;
  }),
);

/** (No contact is in a directory: who's found there is the search's.) */
export const inSource = (c: Card, s: Source) =>
  s.kind === 'all' ||
  (s.kind === 'local' && c.google == null) ||
  (s.kind === 'account' && c.google === s.id) ||
  (s.kind === 'group' && (c.google ?? null) === s.id && (c.groups ?? []).includes(s.group));

export const sourceCount = (s: Source) => cards().filter((c) => inSource(c, s)).length;

/** Each group's name by account and resource, for the chips on a row. */
const groupNames = createRoot(() =>
  createMemo(() => {
    const m = new Map<string, string>();
    for (const l of contactLinks()) for (const g of l.groups ?? []) m.set(`${l.accountId}:${g.resource}`, g.name);
    for (const g of localGroups()) m.set(`local:${g.resource}`, g.name);
    return m;
  }),
);

/** The groups a contact's row shows (those listed in the sidebar), Starred first. */
export function chipsOf(c: Card): ContactGroup[] {
  return (c.groups ?? [])
    .flatMap((r) => {
      const name = groupNames().get(`${c.google ?? 'local'}:${r}`);
      return name ? [{ resource: r, name }] : [];
    })
    .sort((a, b) => Number(isStarred(b.resource)) - Number(isStarred(a.resource)) || a.name.localeCompare(b.name));
}
