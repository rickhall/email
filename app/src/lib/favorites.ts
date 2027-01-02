import { createEffect, createRoot, createSignal } from 'solid-js';
import { api, events } from '../api';
import { loadPref, savePref } from './format';
import { localSetting, onTaken, onUnlessOff } from './settings';
import { tagInfo, tagList } from './tags';
import {
  accounts,
  activeSearchView,
  endSearchView,
  folderById,
  foldersByAccount,
  openSearchView,
  searchFieldsNow,
  searchQuery,
  searchScopeNow,
  searchSortNow,
  searchTrash,
  selectedFolderId,
  type SearchScope,
  type SearchView,
} from '../state';
import type { Folder, ListSort, SearchField } from '../types';
import { t } from '../locales';

// Favorites, above the accounts: folders (right-click → Add to favorites) and saved searches
// (the search's ☆ or "Add to favorites…"), mixed, in the order they were added or arranged,
// remembered between runs. A folder is kept by its account's address and its path, not its row
// id: ids are reused (an account removed and another added can get them), and a folder that
// comes back (an account added again) gets a new one. A saved search keeps its query, where it
// looked (every account, one account, or one folder: by address and path the same way) and what
// plain words it matched in. One whose folder or account is gone isn't shown, and keeps its place
// should it come back.
//
// The order is a list of keys (`ui.favoriteFolders`): a folder's, or `search:<id>` for a saved
// search, whose details are in `ui.savedSearches`. A copy of the app from before saved searches
// takes those keys for folders that aren't here: it doesn't show them, and keeps them, in their
// places, so going back and forth loses nothing.

const PREF = 'ui.favoriteFolders';
const SEARCHES_PREF = 'ui.savedSearches';

/** Favorites stay at the top of the sidebar and rail while the folders under them scroll
 *  (Settings › General › Appearance); on unless turned off. */
const PIN_PREF = 'ui.pinFavorites';
export const [pinFavorites, setPinFavorites] = localSetting(PIN_PREF, onUnlessOff);

/** A search kept in Favorites. */
export interface SavedSearch {
  id: string;
  name: string;
  query: string;
  scope: SearchScope;
  /** The account's address, for a scope of one account or one folder. */
  account?: string;
  /** The folder's path, for a scope of one folder. */
  path?: string[];
  /** null: every field. */
  fields: SearchField[] | null;
  /** Its order (View options › Sort by, #91); left out (saved before it was kept): the
   *  search's own choice. */
  sort?: ListSort;
}

/** A favorite as shown: a folder or a saved search; `key` names it in the saved order. */
export type Favorite = { key: string; folder: Folder; search?: undefined } | { key: string; search: SavedSearch; folder?: undefined };

const validSearch = (x: unknown): x is SavedSearch => {
  const s = x as SavedSearch;
  return (
    !!s &&
    typeof s.id === 'string' &&
    typeof s.name === 'string' &&
    typeof s.query === 'string' &&
    ['accounts', 'all', 'folder'].includes(s.scope) &&
    (s.fields === null || Array.isArray(s.fields))
  );
};

const SEARCH = 'search:';
export const searchKey = (s: SavedSearch) => `${SEARCH}${s.id}`;

const loadKeys = () => loadPref<unknown[]>(PREF, []).filter((k): k is string => typeof k === 'string');
const loadSearches = () =>
  loadPref<unknown[]>(SEARCHES_PREF, [])
    .filter(validSearch)
    .filter((s) => keys().includes(searchKey(s)));
const [keys, setKeys] = createSignal<string[]>(loadKeys());
const [searches, setSearches] = createSignal<SavedSearch[]>(loadSearches());
// Changed on another of the user's computers (lib/settingsSync.ts): both are saved by then.
for (const key of [PREF, SEARCHES_PREF])
  onTaken(key, () => {
    setKeys(loadKeys());
    setSearches(loadSearches());
  });

function storeKeys(next: string[]) {
  setKeys(next);
  savePref(PREF, next);
}
function storeSearches(next: SavedSearch[]) {
  setSearches(next);
  savePref(SEARCHES_PREF, next);
}

/** A folder's lasting name: its account's address and its path. */
export function favKey(f: Folder): string | null {
  const email = (accounts() ?? []).find((a) => a.id === f.accountId)?.email;
  return email ? `${email.toLowerCase()}\u0000${f.path.join('\u0001')}` : null;
}

export function isFavorite(f: Folder): boolean {
  const k = favKey(f);
  return k != null && keys().includes(k);
}

export function toggleFavorite(f: Folder): void {
  const k = favKey(f);
  if (k == null) return;
  storeKeys(keys().includes(k) ? keys().filter((x) => x !== k) : [...keys(), k]);
}

/** The favorites that are here, in their order. */
export function favorites(): Favorite[] {
  const byKey = new Map<string, Folder>();
  for (const list of Object.values(foldersByAccount)) {
    for (const f of list) {
      const k = favKey(f);
      if (k != null && f.selectable) byKey.set(k, f);
    }
  }
  const searchByKey = new Map(searches().map((s) => [searchKey(s), s]));
  return keys().flatMap((key): Favorite[] => {
    const search = searchByKey.get(key);
    if (search) return viewOf(search) ? [{ key, search }] : [];
    const folder = byKey.get(key);
    return folder ? [{ key, folder }] : [];
  });
}

/** The favorite folders that are here, in their order. */
export function favoriteFolders(): Folder[] {
  return favorites().flatMap((x) => x.folder ?? []);
}

/** Where a favorite is among those shown (-1 if it isn't one). */
export function favoriteIndex(key: string | null): number {
  return key == null ? -1 : favorites().findIndex((x) => x.key === key);
}

/** Move a favorite to place `to` among those shown (dragging it, Alt+↑/↓, Move up/down).
 *  Ones not shown (their folder gone for now) keep their places in the saved list. */
export function moveFavorite(key: string | null, to: number): void {
  if (key == null) return;
  const shown = favorites().map((x) => x.key);
  const from = shown.indexOf(key);
  const dest = Math.max(0, Math.min(shown.length - 1, to));
  if (from < 0 || dest === from) return;
  const order = shown.filter((x) => x !== key);
  order.splice(dest, 0, key);
  const isShown = new Set(shown);
  let i = 0;
  storeKeys(keys().map((x) => (isShown.has(x) ? order[i++]! : x)));
}

// ------------------------------------------------------------- saved searches

type SearchSpec = Omit<SavedSearch, 'id' | 'name'>;

/** The search on screen, as it would be saved (without id and name); null without one. */
function searchOnScreen(): SearchSpec | null {
  const query = searchQuery().trim();
  if (!query) return null;
  const scope = searchScopeNow();
  const v = activeSearchView();
  const folder = folderById(v?.folderId ?? selectedFolderId());
  const accountId = v?.accountId ?? folder?.accountId;
  const account = accounts()?.find((a) => a.id === accountId)?.email.toLowerCase();
  return {
    query,
    scope,
    ...(scope !== 'accounts' && account ? { account } : {}),
    ...(scope === 'folder' && folder ? { path: [...folder.path] } : {}),
    fields: searchFieldsNow(),
    sort: searchSortNow(),
  };
}

const sameFields = (a: SearchField[] | null, b: SearchField[] | null) => a === b || (!!a && !!b && a.length === b.length && a.every((f) => b.includes(f)));
const sameSearch = (a: SearchSpec, b: SearchSpec) =>
  a.query === b.query &&
  a.scope === b.scope &&
  (a.account ?? '') === (b.account ?? '') &&
  (a.path ?? []).join('\u0001') === (b.path ?? []).join('\u0001') &&
  sameFields(a.fields, b.fields) &&
  (a.sort == null || b.sort == null || a.sort === b.sort);

export const savedSearches = searches;

/** The saved search that is the search on screen (its query, where it looks, what it matches in). */
export function savedSearchOnScreen(): SavedSearch | null {
  const now = searchOnScreen();
  return now ? (searches().find((s) => sameSearch(s, now)) ?? null) : null;
}

/** The tag a search is for, when it's only `tag:"Work"` (or `tag:work`) of a tag that exists. */
export function tagOf(query: string): string | null {
  const m = /^tag:(?:"([^"]+)"|(\S+))$/i.exec(query.trim());
  const name = (m?.[1] ?? m?.[2])?.toLowerCase();
  if (!name) return null;
  return tagList().find((x) => x.name.toLowerCase() === name || x.keyword === name)?.keyword ?? null;
}

/** What a saved search is plainly about, for its icon: one `from:`, `to:` or `attachment:` term
 *  (or its other spellings: `cc:`, `file:`…), or `is:starred`, and nothing else. Anything else
 *  is just a search. */
export function searchKindOf(query: string): 'from' | 'to' | 'attachment' | 'starred' | null {
  if (/^is:(starred|flagged)$/i.test(query.trim())) return 'starred';
  const m = /^([a-z]+):(?:"[^"]+"|\S+)$/i.exec(query.trim());
  switch (m?.[1]?.toLowerCase()) {
    case 'from':
      return 'from';
    case 'to':
    case 'cc':
      return 'to';
    case 'attachment':
    case 'attachments':
    case 'file':
    case 'files':
      return 'attachment';
    default:
      return null;
  }
}

/** A name for the search on screen: its tag's name for a tag's search, else the query. */
export function suggestedName(): string {
  const q = searchQuery().trim();
  const tag = tagOf(q);
  return tag ? tagInfo(tag).name : q;
}

/** Keep the search on screen in Favorites, called `name`. It stays on screen, now as opened
 *  from there (its row marked). */
export function addSavedSearch(name: string): SavedSearch | null {
  const now = searchOnScreen();
  if (!now) return null;
  const s: SavedSearch = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name: name.trim() || now.query, ...now };
  storeSearches([...searches(), s]);
  storeKeys([...keys(), searchKey(s)]);
  const view = viewOf(s);
  if (view) openSearchView(view);
  return s;
}

/** The saved search called `name` (case aside), but `except`. */
export function savedSearchNamed(name: string, except?: string): SavedSearch | null {
  const n = name.trim().toLowerCase();
  return searches().find((s) => s.id !== except && s.name.trim().toLowerCase() === n) ?? null;
}

/** Saved search `id` becomes the search on screen (its query, where it looks, what it matches
 *  in), keeping its name and its place; opened as it now is. */
export function replaceSavedSearch(id: string): void {
  const now = searchOnScreen();
  if (!now) return;
  const next = searches().map((s) => (s.id === id ? { id: s.id, name: s.name, ...now } : s));
  storeSearches(next);
  const s = next.find((x) => x.id === id);
  const view = s && viewOf(s);
  if (view) openSearchView(view);
}

export function renameSavedSearch(id: string, name: string): void {
  storeSearches(searches().map((s) => (s.id === id ? { ...s, name: name.trim() || s.name } : s)));
}

export function removeSavedSearch(id: string): void {
  // Open, its results stay, but as the search as chosen (where it looks, what it matches in).
  endSearchView(`${SEARCH}${id}`);
  storeKeys(keys().filter((k) => k !== `${SEARCH}${id}`));
  storeSearches(searches().filter((s) => s.id !== id));
}

/** What opening it runs; null when its account or folder isn't here (any more). */
export function viewOf(s: SavedSearch): SearchView | null {
  const v: SearchView = { key: searchKey(s), query: s.query, scope: s.scope, fields: s.fields, ...(s.sort ? { sort: s.sort } : {}) };
  if (s.scope === 'accounts') return v;
  const account = accounts()?.find((a) => a.email.toLowerCase() === s.account);
  if (!account) return null;
  v.accountId = account.id;
  if (s.scope === 'folder') {
    const f = (foldersByAccount[account.id] ?? []).find((x) => x.path.length === s.path?.length && x.path.every((p, i) => p === s.path![i]));
    if (!f) return null;
    v.folderId = f.id;
  }
  return v;
}

export function openSavedSearch(s: SavedSearch): void {
  const v = viewOf(s);
  if (v) openSearchView(v);
}

/** The saved search whose results are on screen (opened from Favorites). */
export const openSavedSearchId = (): string | null => {
  const k = activeSearchView()?.key;
  return k?.startsWith(SEARCH) ? k.slice(SEARCH.length) : null;
};

/** Where it looks, in words ("All accounts", "john.doe@example.com", "Inbox (john.doe@…)"). */
export function savedSearchWhere(s: SavedSearch): string {
  if (s.scope === 'accounts') return t('saveSearch.allAccounts');
  if (s.scope === 'all') return s.account ?? '';
  return `${s.path?.join(' / ') ?? ''}${s.account ? ` (${s.account})` : ''}`;
}

// ------------------------------------------------------------- counts

export interface SearchCount {
  total: number;
  unread: number;
}

/** How many messages each saved search finds, and how many of those are unread; kept up to date
 *  as mail changes (counted again a moment after it settles). Missing until first counted. */
const [counts, setCounts] = createSignal<Record<string, SearchCount>>({});
export const savedSearchCount = (id: string): SearchCount | undefined => counts()[id];

async function countOne(s: SavedSearch): Promise<SearchCount | null> {
  const v = viewOf(s);
  const list = accounts() ?? [];
  if (!v || !list.length) return null;
  // Every account only with more than one (as the search does); with one, that account.
  const accountId = v.scope === 'accounts' ? (list.length > 1 ? null : list[0]!.id) : v.accountId!;
  const folderId = v.scope === 'folder' ? v.folderId! : null;
  // As its results open: without what's only in Trash or Spam unless Search options › Trash
  // and Spam is ticked.
  const hideTrash = folderId == null && !searchTrash();
  const [all, unread] = await Promise.all([
    api.searchMessages(accountId, folderId, s.query, 0, 0, s.fields, hideTrash ? { hideTrash } : undefined, 'received'),
    api.searchMessages(accountId, folderId, s.query, 0, 0, s.fields, { read: false, hideTrash }, 'received'),
  ]);
  return { total: all.total, unread: unread.total };
}

let running = false;
let again = false;
async function recount(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      const next: Record<string, SearchCount> = {};
      for (const s of searches()) {
        try {
          const c = await countOne(s);
          if (c) next[s.id] = c;
        } catch {
          // One the core can't run (yet): it keeps the count it had.
          const had = counts()[s.id];
          if (had) next[s.id] = had;
        }
      }
      // Swapped in whole once every one is counted, so the badges change together.
      setCounts(next);
    } while (again);
  } finally {
    running = false;
  }
}

createRoot(() => {
  // Counted within `ms`: a count already due sooner stands (so a steady stream of changes,
  // as while syncing, can't keep putting it off).
  let later: ReturnType<typeof setTimeout> | undefined;
  let due = Infinity;
  const soon = (ms: number) => {
    if (Date.now() + ms >= due) return;
    clearTimeout(later);
    due = Date.now() + ms;
    later = setTimeout(() => {
      due = Infinity;
      void recount();
    }, ms);
  };
  // Saved, removed or changed, accounts and folders arriving (one scoped to them can be counted),
  // or Trash and Spam ticked or unticked.
  let last = '';
  createEffect(() => {
    const sig = JSON.stringify([searches().map((s) => [s.id, s.query, s.scope, s.account, s.path, s.fields]), (accounts() ?? []).map((a) => a.id), Object.keys(foldersByAccount).length, searchTrash()]);
    if (sig !== last) {
      last = sig;
      soon(50);
    }
  });
  void events.onMessagesChanged(() => soon(1000));
  void events.onFoldersChanged(() => soon(1000));
});
