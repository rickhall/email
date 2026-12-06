import { createSignal } from 'solid-js';
import { loadPref, savePref } from './format';
import {
  accounts,
  activeSearchView,
  folderById,
  foldersByAccount,
  openSearchView,
  searchFieldsNow,
  searchQuery,
  searchScopeNow,
  selectedFolderId,
  type SearchScope,
  type SearchView,
} from '../state';
import type { SearchField } from '../types';

// Search folders: searches saved under a name (the search options' "Save as search folder…"),
// listed in the sidebar under Favorites. Each keeps its query, where it looked (every account,
// one account's folders, or one folder) and what plain words it matched in, and opens with
// those whatever the search's own choices are (`openSearchView`). Kept on this computer, in the
// order saved (Move up / down), as favorites are; an account or folder by its address and path,
// as row ids are reused.

const PREF = 'ui.searchFolders';

export interface SearchFolder {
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
}

const valid = (x: unknown): x is SearchFolder => {
  const s = x as SearchFolder;
  return !!s && typeof s.id === 'string' && typeof s.name === 'string' && typeof s.query === 'string' && ['accounts', 'all', 'folder'].includes(s.scope);
};
const [list, setList] = createSignal<SearchFolder[]>(loadPref<unknown[]>(PREF, []).filter(valid));
export const searchFolders = list;

function store(next: SearchFolder[]) {
  setList(next);
  savePref(PREF, next);
}

/** The search on screen, saved as a search folder called `name`; opened as one (marked). */
export function saveSearchFolder(name: string): SearchFolder | null {
  const query = searchQuery().trim();
  if (!query) return null;
  const scope = searchScopeNow();
  const v = activeSearchView();
  const folder = folderById(v?.folderId ?? selectedFolderId());
  const accountId = v?.accountId ?? folder?.accountId;
  const account = accounts()?.find((a) => a.id === accountId)?.email.toLowerCase();
  const sf: SearchFolder = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim() || query,
    query,
    scope,
    ...(scope !== 'accounts' && account ? { account } : {}),
    ...(scope === 'folder' && folder ? { path: [...folder.path] } : {}),
    fields: searchFieldsNow(),
  };
  store([...list(), sf]);
  const view = viewOf(sf);
  if (view) openSearchView(view);
  return sf;
}

/** What opening it runs; null when its account or folder isn't here (any more). */
export function viewOf(sf: SearchFolder): SearchView | null {
  const v: SearchView = { key: `sf:${sf.id}`, query: sf.query, scope: sf.scope, fields: sf.fields };
  if (sf.scope === 'accounts') return v;
  const account = accounts()?.find((a) => a.email.toLowerCase() === sf.account);
  if (!account) return null;
  v.accountId = account.id;
  if (sf.scope === 'folder') {
    const f = (foldersByAccount[account.id] ?? []).find((x) => x.path.length === sf.path?.length && x.path.every((p, i) => p === sf.path![i]));
    if (!f) return null;
    v.folderId = f.id;
  }
  return v;
}

/** Open it: false when its account or folder is gone. */
export function openSearchFolder(sf: SearchFolder): boolean {
  const v = viewOf(sf);
  if (!v) return false;
  openSearchView(v);
  return true;
}

/** The one whose search is on screen. */
export const openSearchFolderId = (): string | null => {
  const k = activeSearchView()?.key;
  return k?.startsWith('sf:') ? k.slice(3) : null;
};

export function renameSearchFolder(id: string, name: string): void {
  store(list().map((s) => (s.id === id ? { ...s, name: name.trim() || s.name } : s)));
}

export function removeSearchFolder(id: string): void {
  store(list().filter((s) => s.id !== id));
}

/** Move it to place `to`. */
export function moveSearchFolder(id: string, to: number): void {
  const cur = list();
  const from = cur.findIndex((s) => s.id === id);
  const dest = Math.max(0, Math.min(cur.length - 1, to));
  if (from < 0 || from === dest) return;
  const next = cur.filter((s) => s.id !== id);
  next.splice(dest, 0, cur[from]!);
  store(next);
}

/** Where it looks, in words ("All accounts", "john.doe@example.com", "Inbox"). */
export function searchFolderWhere(sf: SearchFolder): string {
  if (sf.scope === 'accounts') return 'All accounts';
  if (sf.scope === 'all') return sf.account ?? '';
  return `${sf.path?.join(' / ') ?? ''}${sf.account ? ` (${sf.account})` : ''}`;
}
