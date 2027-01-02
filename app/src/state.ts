import { batch, createEffect, createMemo, createRoot, createSignal, on, untrack } from 'solid-js';
import { createStore, produce, reconcile } from 'solid-js/store';
import { api, events, type Account, type Folder, type MessageSummary, type SyncStatus, type ThreadSummary, type ConversationScope, type ListSort, type SearchField } from './api';
import { accountMarks, type AccountMark } from './lib/accountMarks';
import { loadPref, savePref } from './lib/format';
import { localSetting, onChanged, onTaken, onUnlessOff, tellChanged } from './lib/settings';
import { isComposeWindow, isFileWindow } from './lib/windows';
import { googleStatus, syncGoogle } from './lib/googleContacts';
import { showToast } from './components/Toast';
import { t } from './locales';

// ------------------------------------------------------------- accounts & folders

/** null while the initial load is in flight. In the user's order (dragged in the sidebar; kept
 *  by the core, which lists them so), wherever accounts are listed: sidebar, rail, flyout,
 *  switcher, default account. */
const [accounts, setAccounts] = createSignal<Account[] | null>(null);
/** Whether account `id` is muted (#110): its counts subdued, Next unread passes it by. */
export const mutedAccount = (id: number | undefined): boolean => id != null && !!accounts()?.find((a) => a.id === id)?.muted;
/** Folder `f`'s count is gray, in the sidebar and on the rail: its account is muted (#110), or it
 *  counts drafts, which aren't new mail. */
export const quietCount = (f: Folder): boolean => mutedAccount(f.accountId) || f.role === 'drafts';

/** Where the order was kept before the core kept it: moved there once, then dropped. */
const OLD_ORDER_KEY = 'ui.accountOrder';
async function moveOldOrder(): Promise<void> {
  const ids = loadPref<number[] | null>(OLD_ORDER_KEY, null);
  if (!Array.isArray(ids)) return;
  await api.setAccountOrder(ids);
  try {
    localStorage.removeItem(OLD_ORDER_KEY);
  } catch {
    /* storage unavailable */
  }
}

/** An account as the app names it: its nickname, else its address. */
export function accountName(a: { nickname?: string | null; email: string }): string {
  return a.nickname?.trim() || a.email;
}

/** For a tooltip: the nickname with the address beside it, else the address. */
export function accountTitle(a: { nickname?: string | null; email: string }): string {
  const n = a.nickname?.trim();
  return n ? `${n} (${a.email})` : a.email;
}

/** Each account's marker (letter and colour), told apart from the others'. */
const marks = createRoot(() => createMemo(() => accountMarks(accounts() ?? [])));
export function accountMark(a: Account): AccountMark {
  const letter = (a.email[0] ?? '?').toUpperCase();
  return marks().get(a.id) ?? { letter, color: 'var(--text-3)', autoLetter: letter, autoColor: 'var(--text-3)' };
}

/** Move account `id` to position `to` (0 = first). */
export function moveAccount(id: number, to: number): void {
  const list = accounts() ?? [];
  const moved = list.find((a) => a.id === id);
  if (!moved) return;
  const next = list.filter((a) => a.id !== id);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, moved);
  setAccounts(next);
  api.setAccountOrder(next.map((a) => a.id)).then(
    () => tellChanged('accounts'),
    (e) => {
      console.error('set_account_order', e);
      void reloadAccounts(false);
    },
  );
}
const [foldersByAccount, setFoldersByAccount] = createStore<Record<number, Folder[]>>({});
const [syncByAccount, setSyncByAccount] = createStore<Record<number, SyncStatus | undefined>>({});
const [selectedFolderId, setSelectedFolderId] = createSignal<number | null>(null);

/** Selected message id plus the summary row it came from (for an instant reader header). */
const [selectedMessageId, setSelectedMessageId] = createSignal<number | null>(null);
const [selectedSummary, setSelectedSummary] = createSignal<MessageSummary | null>(null);

/** "Group by conversation" as chosen (persisted). */
const [threadedPref, setThreadedSig] = createSignal<boolean>(onUnlessOff(loadPref<unknown>('ui.threaded', true)));
/** The folder list's order (and grouping); app-wide, persisted. */
const sortOf = (s: unknown): ListSort => (s === 'from' || s === 'to' || s === 'size' ? s : 'received');
const [listSort, setListSortSig] = createSignal<ListSort>(sortOf(loadPref<unknown>('ui.listSort', 'received')));
/** Conversation view in effect: list shows threads, reader shows the whole conversation. Only
 *  sorted by date: a conversation has no one sender to sort or group it by. */
const threaded = createRoot(() => createMemo(() => threadedPref() && listSort() === 'received'));
const [selectedThread, setSelectedThread] = createSignal<ThreadSummary | null>(null);
const selectedThreadId = () => selectedThread()?.id ?? null;

export {
  threaded,
  threadedPref,
  listSort,
  selectedThread,
  selectedThreadId,
  accounts,
  foldersByAccount,
  syncByAccount,
  selectedFolderId,
  selectedMessageId,
  selectedSummary,
};

/** The folder's account can keep tags and snooze: its server keeps keywords (known after its
 *  first sync), or (Microsoft) they go through Microsoft Graph. */
export function keywordsOk(folderId: number | null): boolean {
  const f = folderById(folderId);
  return !!f && (accounts() ?? []).some((a) => a.id === f.accountId && (a.keywords === true || a.graph));
}

export function folderById(id: number | null): Folder | undefined {
  if (id == null) return undefined;
  for (const list of Object.values(foldersByAccount)) {
    const f = list.find((x) => x.id === id);
    if (f) return f;
  }
  return undefined;
}

/** Keep the selected row's copy in step after a local change (read/star). */
export function patchSelectedSummary(id: number, patch: Partial<MessageSummary>): void {
  const cur = selectedSummary();
  if (cur && cur.id === id) setSelectedSummary({ ...cur, ...patch });
}

/** Bumped by every read/unread action, so that opening a message (which marks it read once
 *  its body is shown) leaves alone a choice made while the body was loading. */
let readChanges = 0;
export function noteReadChange(): void {
  readChanges++;
}
export function readChangeCount(): number {
  return readChanges;
}

export function selectMessage(m: MessageSummary | null): void {
  if (m && searchActive()) pickedInSearch = true;
  batch(() => {
    setSelectedMessageId(m ? m.id : null);
    setSelectedSummary(m ? { ...m } : null);
  });
}

// ------------------------------------------------------------- main view

/** What fills the window beside the sidebar: mail, the conversations shown as chats (#131,
 *  every account's, as a list over the folder's), or the address book. */
export type MainView = 'mail' | 'chats' | 'contacts';
/** The view on screen, remembered so the app opens on it again. */
const VIEW_KEY = 'ui.view';
const [mainView, setMainViewSig] = createSignal<MainView>(
  ((v) => (v === 'contacts' || v === 'chats' ? v : 'mail'))(loadPref<string>(VIEW_KEY, 'mail')),
);
/** The view the address book was opened from, for its shortcut to go back to. */
let beforeContacts: MainView = 'mail';
function setMainView(v: MainView): void {
  const from = untrack(mainView);
  if (v === 'contacts' && from !== 'contacts') beforeContacts = from;
  setMainViewSig(v);
  savePref(VIEW_KEY, v);
}
/** The address book's shortcut (and menu item): to it, or back to the view it was opened from.
 *  (The views' buttons only go to their view.) */
export function toggleContacts(): void {
  setMainView(untrack(mainView) === 'contacts' ? beforeContacts : 'contacts');
}
/** Mail's conversation while Chats is open (Chats has a selection of its own), for going back:
 *  the one selected on going there, or the folder's remembered one when the app opens on Chats. */
let mailThread: ThreadSummary | null = null;
export const keptForMail = () => mailThread;
export function keepForMail(t: ThreadSummary | null): void {
  mailThread = t;
}
export { mainView, setMainView };
/** In Chats: one account's (its id), or every account's (null). */
const [chatsAccount, setChatsAccount] = createSignal<number | null>(null);
export { chatsAccount, setChatsAccount };

// ------------------------------------------------------------- sender pane

/** The pane beside the reader with everything from the sender on screen. Persisted. */
const [senderPane, setSenderPaneSig] = createSignal<boolean>(loadPref<boolean>('ui.senderPane', false) === true);
export { senderPane };
export function setSenderPane(on: boolean): void {
  setSenderPaneSig(on);
  savePref('ui.senderPane', on);
}

// ------------------------------------------------------------- conversation scope

/** Which messages of a conversation to show; global, persisted. */
const [conversationScope, setConversationScopeSig] = createSignal<ConversationScope>(
  loadPref<ConversationScope>('ui.conversationScope', 'folder') === 'all' ? 'all' : 'folder',
);
const [includeTrash, setIncludeTrashSig] = createSignal<boolean>(loadPref<boolean>('ui.includeTrash', false) === true);
export { conversationScope, includeTrash };

export function setConversationScope(s: ConversationScope): void {
  setConversationScopeSig(s);
  savePref('ui.conversationScope', s);
}
export function setIncludeTrash(v: boolean): void {
  setIncludeTrashSig(v);
  savePref('ui.includeTrash', v);
}

// ------------------------------------------------------------- quick search

/** Where a search looks: every account, the current account's folders, or the current folder. */
export type SearchScope = 'accounts' | 'all' | 'folder';
const [searchQuery, setSearchQuerySig] = createSignal('');
const [searchScope, setSearchScopeSig] = createSignal<SearchScope>(
  ((s) => (s === 'folder' || s === 'accounts' ? s : 'all'))(loadPref<SearchScope>('ui.searchScope', 'all')),
);
export const ALL_SEARCH_FIELDS: SearchField[] = ['sender', 'recipients', 'subject', 'body', 'attachments'];
/** What plain words can be looked for in, in the order "Match in" lists them. */
export const SEARCH_FIELDS: { field: SearchField; label: string }[] = [
  { field: 'subject', label: t('searchOptions.fields.subject') },
  { field: 'sender', label: t('searchOptions.fields.sender') },
  { field: 'recipients', label: t('searchOptions.fields.recipients') },
  { field: 'body', label: t('searchOptions.fields.body') },
  { field: 'attachments', label: t('searchOptions.fields.attachments') },
];
/** The fields among `v` (a saved choice), none twice; null when none are. */
const fieldsOf = (v: unknown): SearchField[] | null => {
  if (!Array.isArray(v)) return null;
  const fields = ALL_SEARCH_FIELDS.filter((f) => v.includes(f));
  return fields.length ? fields : null;
};
function loadFields(): SearchField[] {
  const saved = loadPref<unknown>('ui.searchIn', null);
  const v = fieldsOf(saved);
  if (v) return v;
  // None but Headers: the headers alone.
  if (Array.isArray(saved) && loadPref<boolean>('ui.searchHeaders', false) === true) return [];
  // Chosen with the chips (before the drop-down list): as it was, but every field there was
  // then on means everything (the attachments too).
  const old = fieldsOf(loadPref<unknown>('ui.searchFields', null));
  if (!old || ['sender', 'recipients', 'subject'].every((f) => old.includes(f as SearchField))) return ALL_SEARCH_FIELDS;
  return old;
}
const [searchFields, setSearchFieldsSig] = createSignal<SearchField[]>(loadFields());
/** Match in › Headers: plain words are looked for in every header too (names and values, as
 *  X-Mailer or a calendar's), apart from "Everything", as most headers are servers and addresses. */
const [searchHeaders, setSearchHeadersSig] = createSignal(loadPref<boolean>('ui.searchHeaders', false) === true);
export { searchQuery, searchScope, searchFields, searchHeaders };

/** Fields for search_messages: null when all are on (and not the headers). */
export const searchFieldsArg = (): SearchField[] | null => {
  if (!searchHeaders()) return searchFields().length === ALL_SEARCH_FIELDS.length ? null : searchFields();
  return [...searchFields(), 'headers'];
};
export function setSearchHeaders(on: boolean): void {
  setSearchHeadersSig(on);
  savePref('ui.searchHeaders', on);
}

/** Match plain words in `fields`. None: nothing is looked for until one is ticked again (and
 *  the app starts again with everything, as `loadFields` takes none for no choice). */
export function setSearchFields(fields: SearchField[]): void {
  setSearchView(null);
  const next = ALL_SEARCH_FIELDS.filter((f) => fields.includes(f));
  setSearchFieldsSig(next);
  savePref('ui.searchIn', next);
}
/** One field on or off; `only`: just that one. */
export function toggleSearchField(f: SearchField, only = false): void {
  const cur = searchFields();
  setSearchFields(only ? [f] : cur.includes(f) ? cur.filter((x) => x !== f) : [...cur, f]);
}
export const searchActive = () => searchQuery().trim() !== '';

/** Selection before the search started, restored when the query is cleared. */
let preSearchSelection: MessageSummary | null = null;
/** A result was picked during this search (see `setSearchQuery`). */
let pickedInSearch = false;

export function setSearchQuery(q: string): void {
  // A saved search's or a tag's own terms end once the query is changed: typing the same query
  // again later is the search as chosen, not that one.
  if (searchView() && searchView()!.query !== q) setSearchView(null);
  const was = searchActive();
  setSearchQuerySig(q);
  const now = searchActive();
  if (!was && now) {
    preSearchSelection = selectedSummary();
    pickedInSearch = false;
  } else if (was && !now) {
    // Trash and Spam shown by the results' link were for that search.
    setSearchTrashOnce(false);
    const before = preSearchSelection;
    preSearchSelection = null;
    const picked = pickedInSearch ? selectedSummary() : null;
    pickedInSearch = false;
    const folderId = selectedFolderId();
    if (picked && folderId != null) {
      // A result picked during the search stays open if the folder has it (the folder's list
      // finds and selects it, or its conversation); else the selection from before comes back.
      setRevealRequest({ folderId, id: picked.id, fallback: () => selectMessage(before) });
    } else selectMessage(before);
  }
}

/** Search options › Trash and Spam: a search of every folder finds what's only in them too
 *  (else the results' header counts it, a click away). Kept as Search in and Match in are, and
 *  in sight while on (`scopeLabel`). */
const [searchTrash, setSearchTrashSig] = createSignal<boolean>(loadPref<boolean>('ui.searchTrash', false) === true);
export { searchTrash };
export function setSearchTrash(on: boolean): void {
  // The option, ticked or unticked, says it all: no one-off showing stays on beside it.
  setSearchTrashOnce(false);
  setSearchTrashSig(on);
  savePref('ui.searchTrash', on);
}
/** Trash and Spam shown for this search only, by the results' "N more in Trash and Spam" (as a
 *  conversation's hidden messages are shown): not kept, and the option stays as it is. Over when
 *  the search is cleared or a saved search opens; changing its words keeps it. */
const [searchTrashOnce, setSearchTrashOnce] = createSignal(false);
export { searchTrashOnce, setSearchTrashOnce };
/** Whether a search of every folder finds what's only in Trash or Spam now: the option, or this
 *  search's one-off showing. */
export const searchTrashNow = () => searchTrash() || searchTrashOnce();

export function setSearchScope(s: SearchScope): void {
  setSearchView(null);
  setSearchScopeSig(s);
  savePref('ui.searchScope', s);
}

/** A search opened on its own terms (a saved search in Favorites, a tag's chip): its query, where it looks and
 *  what plain words it matches in, whatever the search's own choices (which stay as chosen).
 *  Over for good once the query changes, a scope or a field is picked, or it's removed. `key` says which row opened
 *  it (`tag:…`, `search:<id>`); `accountId` / `folderId` for a scope of one account or folder. */
export interface SearchView {
  key: string;
  query: string;
  scope: SearchScope;
  accountId?: number;
  folderId?: number;
  /** null: every field; left out: the search's own choice */
  fields?: SearchField[] | null;
  /** its order (View options › Sort by); left out: the search's own choice */
  sort?: ListSort;
}
const [searchView, setSearchView] = createSignal<SearchView | null>(null);
export function openSearchView(v: SearchView): void {
  // A saved search opens as its badge counts: with Trash and Spam only if the option says so.
  setSearchTrashOnce(false);
  setSearchQuery(v.query);
  setSearchView(v);
}
/** It's gone (a saved search removed): if it's the one on screen, that's now the search as
 *  chosen. */
export function endSearchView(key: string): void {
  if (searchView()?.key === key) setSearchView(null);
}
/** That search, while it's the one on screen. */
export const activeSearchView = (): SearchView | null => {
  const v = searchView();
  return v && v.query === searchQuery() ? v : null;
};
/** A tag's mail: its search (`tag:"Work"`) in every account and folder. */
export function openTagView(query: string): void {
  openSearchView({ key: `tag:${query}`, query, scope: 'accounts' });
}
/** Search results' own order (View options › Sort by while searching, #91): apart from the
 *  folders', so a folder sorted by sender doesn't sort its searches; newest first to start,
 *  persisted. */
const [searchSort, setSearchSortSig] = createSignal<ListSort>(sortOf(loadPref<unknown>('ui.searchSort', 'received')));
/** The results' order now: a saved search's own, else as chosen. */
export const searchSortNow = (): ListSort => activeSearchView()?.sort ?? searchSort();
export function setSearchSort(s: ListSort): void {
  const v = activeSearchView();
  // A saved search open: its order for now (what's saved stays, as with its other choices).
  if (v?.sort) return void setSearchView({ ...v, sort: s });
  setSearchSortSig(s);
  savePref('ui.searchSort', s);
}
/** Where the search looks now: as a search opened on its own terms says, else as chosen. */
export const searchScopeNow = (): SearchScope => activeSearchView()?.scope ?? searchScope();
/** What plain words are matched in now (null: everything). */
export const searchFieldsNow = (): SearchField[] | null => {
  const v = activeSearchView();
  return v && v.fields !== undefined ? v.fields : searchFieldsArg();
};

export function selectThread(t: ThreadSummary | null): void {
  if (t && t.id === selectedThreadId()) return;
  setSelectedThread(t ? { ...t, participants: [...t.participants] } : null);
}

// ------------------------------------------------------------- what the reader shows

// The readers follow the selection a painted frame later: building a message (an HTML document
// per message of a conversation) and tearing down the last one can take a while in WebKit, and
// done in the same step it held up the highlight too. While the selection moves quickly (arrow
// keys held), the reader waits for a pause instead of building every message passed over.
// Actions use the selection itself: they apply to what's highlighted.
const [readerThread, setReaderThread] = createSignal<ThreadSummary | null>(null);
const [readerMessageId, setReaderMessageId] = createSignal<number | null>(null);
export { readerThread, readerMessageId };

/** Slower than this (ms) is written to the app log. */
const SLOW_MS = 250;
let lastSelect = 0;
let readerFrame = 0;
let readerTimer: ReturnType<typeof setTimeout> | undefined;
let readerPending: (() => void) | null = null;

function showSelection(selectedAt: number) {
  readerPending = null;
  const start = performance.now();
  const t = untrack(selectedThread);
  batch(() => {
    setReaderThread(t);
    setReaderMessageId(untrack(selectedMessageId));
  });
  // The reader's work and its layout are done by the second frame from here.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const ms = Math.round(performance.now() - start);
      if (ms > SLOW_MS) {
        const what = t ? `conversation of ${t.messageCount} messages` : 'message';
        void api.uiLog(`slow reader: ${ms} ms to show a ${what} (${Math.round(start - selectedAt)} ms after selecting)`).catch(() => {});
      }
    }),
  );
}

createRoot(() =>
  createEffect(
    on([selectedThread, selectedMessageId], () => {
      const now = performance.now();
      const rapid = now - lastSelect < 150;
      lastSelect = now;
      cancelAnimationFrame(readerFrame);
      clearTimeout(readerTimer);
      readerPending = () => showSelection(now);
      if (rapid) {
        readerTimer = setTimeout(() => readerPending?.(), 120);
        return;
      }
      // After the highlight is painted (the frame's callback runs before its paint: wait for the
      // next task).
      readerFrame = requestAnimationFrame(() => {
        const painted = Math.round(performance.now() - now);
        if (painted > SLOW_MS) void api.uiLog(`slow highlight: ${painted} ms from selecting to the frame`).catch(() => {});
        readerTimer = setTimeout(() => readerPending?.(), 0);
      });
    }),
  ),
);

/** Show the selection in the reader now (before moving focus into it). */
export function flushReader(): void {
  if (!readerPending) return;
  cancelAnimationFrame(readerFrame);
  clearTimeout(readerTimer);
  readerPending();
}

export function setThreaded(v: boolean): void {
  if (v === threadedPref()) return;
  showThreaded(v);
  savePref('ui.threaded', v);
}
function showThreaded(v: boolean): void {
  batch(() => {
    const was = threaded();
    setThreadedSig(v);
    if (threaded() !== was) {
      selectMessage(null);
      selectThread(null);
    }
  });
}

/** Sort (and group) the folder list. Switching in or out of conversations (they only sort by
 *  date) starts without a selection, like "Group by conversation"; otherwise it stays. */
export function setListSort(s: ListSort): void {
  if (s === listSort()) return;
  showListSort(s);
  savePref('ui.listSort', s);
}
function showListSort(s: ListSort): void {
  batch(() => {
    const was = threaded();
    setListSortSig(s);
    if (threaded() !== was) {
      selectMessage(null);
      selectThread(null);
    }
  });
}

// Those changed on another of the user's computers (lib/settingsSync.ts), shown here.
onTaken('ui.threaded', (v) => showThreaded(onUnlessOff(v)));
onTaken('ui.listSort', (v) => showListSort(sortOf(v)));
onTaken('ui.searchSort', (v) => setSearchSortSig(sortOf(v)));
onTaken('ui.senderPane', (v) => setSenderPaneSig(v === true));
onTaken('ui.conversationScope', (v) => setConversationScopeSig(v === 'all' ? 'all' : 'folder'));
onTaken('ui.includeTrash', (v) => setIncludeTrashSig(v === true));
onTaken('ui.searchScope', (v) => setSearchScopeSig(v === 'folder' || v === 'accounts' ? v : 'all'));
onTaken('ui.searchIn', () => setSearchFieldsSig(loadFields()));
onTaken('ui.searchTrash', (v) => setSearchTrashSig(v === true));

/** Rows picked in the folder list (⌘/Ctrl-click, ⇧-click, Select All): their ids (messages,
 *  or conversations when grouped). Fewer than two is no selection of several: the open row
 *  is just the selected one then. Cleared when the list goes (another folder, sort, filter). */
const [picked, setPickedSig] = createSignal<ReadonlySet<number>>(new Set());
export { picked };
export function setPicked(ids: Iterable<number>): void {
  const s = new Set(ids);
  if (s.size < 2 && picked().size === 0) return;
  setPickedSig(s.size >= 2 ? s : new Set<number>());
}
export const multiPicked = () => picked().size >= 2;

/** The Add account form is open (sidebar, Settings › Accounts, File menu). */
const [addingAccount, setAddingAccount] = createSignal(false);
export { addingAccount, setAddingAccount };

/** The list's quick filter (View options › Show). Not kept between runs: a list that starts
 *  filtered looks like missing mail. */
export type QuickFilter = { read: boolean | null; flagged: boolean; attachments: boolean };
export const NO_FILTER: QuickFilter = { read: null, flagged: false, attachments: false };
const [listFilter, setListFilterSig] = createSignal<QuickFilter>(NO_FILTER);
export { listFilter };
export const filterOn = (f: QuickFilter = listFilter()) => f.read != null || f.flagged || f.attachments;
export function setListFilter(f: QuickFilter): void {
  const cur = listFilter();
  if (f.read === cur.read && f.flagged === cur.flagged && f.attachments === cur.attachments) return;
  setListFilterSig({ ...f });
}
/** Search results' own quick filter (View options › Show while searching, #91): a folder's
 *  doesn't narrow a search without asking. Not kept between runs, as the folder's isn't. */
const [searchFilter, setSearchFilterSig] = createSignal<QuickFilter>(NO_FILTER);
export { searchFilter };
export function setSearchFilter(f: QuickFilter): void {
  const cur = searchFilter();
  if (f.read === cur.read && f.flagged === cur.flagged && f.attachments === cur.attachments) return;
  setSearchFilterSig({ ...f });
}
/** View options' Sort by and Show: the search's while searching, else the folder's. */
export const viewSort = (): ListSort => (searchActive() ? searchSortNow() : listSort());
export const setViewSort = (s: ListSort): void => (searchActive() ? setSearchSort(s) : setListSort(s));
export const viewFilter = (): QuickFilter => (searchActive() ? searchFilter() : listFilter());
export const setViewFilter = (f: QuickFilter): void => (searchActive() ? setSearchFilter(f) : setListFilter(f));

/** "Unread · Starred · With attachments" */
export function filterLabel(f: QuickFilter = listFilter()): string {
  return [
    f.read === false ? t('messageList.filter.unread') : f.read === true ? t('messageList.filter.read') : null,
    f.flagged ? t('messageList.filter.starred') : null,
    f.attachments ? t('messageList.filter.attachments') : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

// N/P crossed into another folder: once its list is up, it selects the first (or, going back,
// the last) unread message there.
let unreadOnArrival: { folderId: number; back: boolean } | null = null;

export function selectFolderAtUnread(id: number, back: boolean): void {
  unreadOnArrival = { folderId: id, back };
  selectFolder(id);
}

/** For the folder's list, once mounted: whether to select an unread message (and which way). */
export function takeUnreadOnArrival(folderId: number): { back: boolean } | null {
  const u = unreadOnArrival;
  unreadOnArrival = null;
  return u?.folderId === folderId ? { back: u.back } : null;
}

// A notification was clicked (or a search result picked, and the search cleared): the folder's
// list opens this message once it's up (or, already showing that folder, right away); in
// conversation view, its conversation. `fallback` runs if the folder doesn't have it. A new
// object each time, so the same message works twice.
export interface Reveal {
  folderId: number;
  /** a message id (never a conversation's) */
  id: number;
  fallback?: () => void;
}
const [revealRequest, setRevealRequest] = createSignal<Reveal | null>(null);

/** Requests already taken. Not cleared through the signal: that would re-run the list's effect
 * watching it, and so cancel the opening just started. */
const revealsTaken = new WeakSet<Reveal>();

/** For the folder's list: the message to open, if one was asked for there (taken once). */
export function takeReveal(folderId: number): Reveal | null {
  const r = untrack(revealRequest);
  if (!r || r.folderId !== folderId || revealsTaken.has(r)) return null;
  revealsTaken.add(r);
  return r;
}
export { revealRequest };

// A reveal that selected a conversation: which of its messages to open (expanded, scrolled to)
// instead of the newest. Taken once, by the conversation's reader (as it opens, or if it's open).
const [conversationFocus, setConversationFocus] = createSignal<{ threadId: number; messageId: number } | null>(null);
const focusTaken = new WeakSet<object>();
export { conversationFocus };
export function focusInConversation(threadId: number, messageId: number): void {
  setConversationFocus({ threadId, messageId });
}
/** For a conversation's reader: the message to open, if one was asked for there. */
export function takeConversationFocus(threadId: number): number | null {
  const f = untrack(conversationFocus);
  if (!f || f.threadId !== threadId || focusTaken.has(f)) return null;
  focusTaken.add(f);
  return f.messageId;
}

/** Show the folder and, if given, select this message in it. */
export function revealMessage(folderId: number, id: number | null): void {
  if (searchActive()) setSearchQuery('');
  if (id != null) setRevealRequest({ folderId, id });
  selectFolder(folderId);
}

// New-mail notifications (Settings › Notifications); the core is told at startup and on change.
export const [notifyNewMail, setNotifyNewMail] = localSetting('notify.newMail', onUnlessOff, { tell: pushNotifySettings });
// Also while Email is the window in use (several accounts: which one got it isn't on screen).
export const [notifyInUse, setNotifyInUse] = localSetting('notify.whileInUse', onUnlessOff, { tell: pushNotifySettings });
// Who it's from and the subject (off: only that there's mail, for screens others can see).
export const [notifyDetails, setNotifyDetails] = localSetting('notify.details', onUnlessOff, { tell: pushNotifySettings });
// How many unread messages the Inboxes have, on the Dock icon (macOS; the core counts them).
export const [dockCount, setDockCount] = localSetting('notify.dockCount', onUnlessOff, { tell: pushNotifySettings });
function pushNotifySettings(): void {
  api.setNotifications(notifyNewMail(), notifyInUse(), notifyDetails(), dockCount()).catch((e) => console.warn('set_notifications failed', e));
}

export function selectFolder(id: number): void {
  // Picking a folder is for its mail: away from the address book, if that's open.
  setMainView('mail');
  // And away from a saved search's or a tag's mail (a search typed stays, for the folder).
  if (activeSearchView()) setSearchQuery('');
  showFolder(id);
}

/** The folder shown behind whatever view is up: chosen by the app itself (at startup, after an
 *  account goes), which leaves the address book open. */
function showFolder(id: number): void {
  if (selectedFolderId() === id) return;
  batch(() => {
    setSelectedFolderId(id);
    preSearchSelection = null;
    selectMessage(null);
    // (With Chats open, the conversation selected is its chat: the folder's kept for Mail goes.)
    if (untrack(mainView) === 'chats') keepForMail(null);
    else selectThread(null);
  });
  savePref('ui.folder', id);
  api.openFolder(id).catch((e) => console.warn('open_folder failed', e));
}

/** Read an account's folders again now (after making or deleting one), not on the next event. */
export const refreshFolders = (accountId: number): Promise<Folder[]> => loadFolders(accountId);

async function loadFolders(accountId: number): Promise<Folder[]> {
  const list = await api.listFolders(accountId);
  setFoldersByAccount(accountId, reconcile(list, { key: 'id' }));
  return list;
}

function firstInbox(): Folder | undefined {
  for (const a of accounts() ?? []) {
    const f = (foldersByAccount[a.id] ?? []).find((x) => x.role === 'inbox' && x.selectable);
    if (f) return f;
  }
  for (const a of accounts() ?? []) {
    const f = (foldersByAccount[a.id] ?? []).find((x) => x.selectable);
    if (f) return f;
  }
  return undefined;
}

function ensureFolderSelected(): void {
  const cur = selectedFolderId();
  if (cur != null && folderById(cur)?.selectable) return;
  const pref = loadPref<number | null>('ui.folder', null);
  const f = (pref != null && folderById(pref)?.selectable ? folderById(pref) : undefined) ?? firstInbox();
  if (f) showFolder(f.id);
}

/** A compose window, or a message's from a file: just the accounts (for From), no folders or sync. */
export async function loadAccountsOnly(): Promise<void> {
  setAccounts(await api.listAccounts());
}

/** Fetch the accounts and their folders again; after a change (`tell`), the other windows too. */
export async function reloadAccounts(tell = true): Promise<Account[]> {
  const list = await api.listAccounts();
  setAccounts(list);
  await Promise.all(list.map((a) => loadFolders(a.id).catch((e) => console.error('list_folders', e))));
  ensureFolderSelected();
  if (tell) tellChanged('accounts');
  return list;
}
// Changed in another window: a compose window only needs the accounts (for From). One removed
// there (in Settings' window) goes here as it does where it's removed.
onChanged('accounts', () => {
  if (isComposeWindow || isFileWindow) return void loadAccountsOnly().catch(() => {});
  void (async () => {
    const now = new Set((await api.listAccounts()).map((a) => a.id));
    for (const id of Object.keys(foldersByAccount).map(Number)) if (!now.has(id)) forgetAccount(id);
    await reloadAccounts(false);
  })().catch(() => {});
});

/** After remove_account: its folders go, and if one was open, another account's Inbox opens. */
export async function onAccountRemoved(id: number): Promise<void> {
  // The shared mailboxes opened through it went with it.
  for (const a of accounts() ?? []) if (a.sharedOf === id) forgetAccount(a.id);
  forgetAccount(id);
  await reloadAccounts();
}

/** An account removed: its folders and sync state go; one of its folders open, it's closed
 *  (`reloadAccounts` then opens another account's Inbox). */
function forgetAccount(id: number): void {
  batch(() => {
    const open = folderById(selectedFolderId())?.accountId === id;
    setFoldersByAccount(produce((all) => void delete all[id]));
    setSyncByAccount(id, undefined);
    if (open) {
      setSelectedFolderId(null);
      selectMessage(null);
      selectThread(null);
    }
  });
}

/** After add_account succeeds: refresh and jump to the new account's inbox. */
export async function onAccountAdded(acc: Account): Promise<void> {
  await reloadAccounts();
  const inbox = (foldersByAccount[acc.id] ?? []).find((f) => f.role === 'inbox');
  if (inbox) selectFolder(inbox.id);
}

/**
 * Single-message selection (flat list or search results) that was archived/deleted elsewhere:
 * clear it so the reader goes blank. Flat: must still be in the open folder. Search: results
 * span folders, so only a message that no longer exists at all is dropped.
 */
let selCheckTimer: ReturnType<typeof setTimeout> | undefined;
/** Messages from Drafts opened in the composer, and what they've become: the conversation each is
 *  in. Saved, scheduled or put back, one becomes another message, which stays open in its place. */
const edited = new Map<number, number | null>();
export function noteEdited(id: number): void {
  if (!edited.has(id)) edited.set(id, untrack(threaded) ? untrack(selectedThreadId) : null);
}
/** How long the reader keeps a message that went, for the one that takes its place. */
export const FOLLOW_MS = 1000;
/** Whether conversation `id` was opened to edit a message of it. */
export const editedThread = (id: number): boolean => [...edited.values()].includes(id);

/** What was selected last (the folder's, not a search's), kept once nothing is. */
let lastSelected: { folderId: number | null; id: number; latest: number | null } | null = null;
/** The message asked for in its place, until something else is selected: it can be replaced again
 *  before it's open (the composer closed at once). */
let following: number | null = null;
createRoot(() =>
  createEffect(() => {
    const t = threaded() ? selectedThread() : null;
    const id = threaded() ? t?.id : selectedMessageId();
    if (id == null || searchActive()) return;
    if (id !== lastSelected?.id) following = null;
    lastSelected = { folderId: untrack(selectedFolderId), id, latest: t?.latestMessageId ?? null };
  }),
);

/** The message open was edited (or scheduled…) and is another one now: open that. */
function followReplaced(e: { from: number; to: number; folderId: number; threadId: number | null }): void {
  const thread = edited.get(e.from);
  edited.set(e.to, e.threadId);
  if (searchActive() || mainView() !== 'mail' || selectedFolderId() !== e.folderId) return;
  const was = lastSelected;
  const now = threaded() ? selectedThreadId() : selectedMessageId();
  if (!was || was.folderId !== e.folderId || (now != null && now !== was.id)) return;
  const mine = following === e.from || (threaded() ? was.id === thread || was.latest === e.from : was.id === e.from);
  if (!mine) return;
  following = e.to;
  setRevealRequest({ folderId: e.folderId, id: e.to });
}

function checkSelectedMessage(changed: number[]) {
  if (threaded() && !searchActive()) return; // conversations check themselves (Conversation.tsx)
  const id = selectedMessageId();
  const folderId = selectedFolderId();
  if (id == null || folderId == null) return;
  const inSearch = searchActive();
  if (!inSearch && !changed.includes(folderId)) return;
  clearTimeout(selCheckTimer);
  selCheckTimer = setTimeout(() => {
    api
      .messageInFolder(id, inSearch ? null : folderId)
      .then((still) => {
        // Only act if nothing changed meanwhile (same message, folder and mode).
        if (still || selectedMessageId() !== id || selectedFolderId() !== folderId || searchActive() !== inSearch) return;
        selectMessage(null);
      })
      .catch(() => {
        /* couldn't tell: keep the selection */
      });
  }, edited.has(id) ? FOLLOW_MS : 60);
}

let started = false;
export async function initApp(): Promise<void> {
  if (started) return;
  started = true;

  // Listening before the first loads: a change between a load and its listener would be lost.
  const listening = [
    events.onFoldersChanged(({ accountId }) => {
      const acc = (accounts() ?? []).find((a) => a.id === accountId);
      if (!acc) {
        void reloadAccounts(false);
        return;
      }
      // Its server's keyword support (tags, snooze) is known at its first sync, and can change:
      // a server found dropping tags. Taken up when it differs.
      api.listAccounts().then(
        (list) => {
          const now = list.find((a) => a.id === accountId);
          const shown = (accounts() ?? []).find((a) => a.id === accountId);
          if (now && shown && now.keywords !== shown.keywords) setAccounts(list);
        },
        (e) => console.warn('list_accounts', e),
      );
      loadFolders(accountId)
        .then(() => ensureFolderSelected())
        .catch((e) => console.error('list_folders', e));
    }),
    events.onMessagesChanged(({ folderIds }) => checkSelectedMessage(folderIds)),
    events.onMessageReplaced(followReplaced),
    events.onSyncStatus((s) => {
      setSyncByAccount(s.accountId, s);
    }),
    events.onOpenMessage(({ folderId, id, gone }) => {
      revealMessage(folderId, id);
      if (gone) showToast({ kind: 'ok', text: t('messageList.gone') });
    }),
  ];
  pushNotifySettings();
  await Promise.all(listening).catch((e) => console.warn('subscribing to core events', e));

  await moveOldOrder().catch((e) => console.warn('moving the account order', e));
  try {
    await reloadAccounts(false);
  } catch (e) {
    console.error('list_accounts failed', e);
    setAccounts([]);
  }
  try {
    const statuses = await api.getSyncStatus();
    // Events received meanwhile are newer than the snapshot; don't clobber them.
    batch(() => statuses.forEach((s) => syncByAccount[s.accountId] || setSyncByAccount(s.accountId, s)));
  } catch (e) {
    console.warn('get_sync_status failed', e);
  }
}

// ------------------------------------------------------------- checking for new mail, or contacts, now

const [checkingMail, setCheckingMail] = createSignal(false);
const [checkingContacts, setCheckingContacts] = createSignal(false);
/** Whether the sync status, its refresh button and F5 are about the contacts: in the address
 *  book, when an account's contacts are linked. Elsewhere they're about mail. */
export const contactsStatus = () => mainView() === 'contacts' && (googleStatus()?.links.length ?? 0) > 0;
/** A check asked for (the refresh button, F5) is under way: the button spins. */
export const checking = () => (contactsStatus() ? checkingContacts() : checkingMail());
/** Check every account for new mail now, or in the address book sync all linked contacts:
 *  "Updating…" (and the button spins) until every account has, and at least briefly, so a
 *  check that finds nothing still visibly happened. */
export function checkNow(): void {
  if (untrack(checking)) return;
  const contacts = untrack(contactsStatus);
  const set = contacts ? setCheckingContacts : setCheckingMail;
  set(true);
  const shown = new Promise((r) => setTimeout(r, 800));
  const check = contacts ? syncGoogle() : api.checkNow();
  void Promise.all([check.catch((e) => console.warn('check failed', e)), shown]).then(() => set(false));
}

// ------------------------------------------------------------- per-folder remembered selection

/** folder id -> last selected thread (t) / message (f) id, with a recency stamp. Persisted. */
type SelMemory = Record<string, { t?: number; f?: number; at: number }>;
const SEL_KEY = 'ui.lastSelection';
const SEL_MAX = 500;
const selMem: SelMemory = (() => {
  const v = loadPref<unknown>(SEL_KEY, {});
  return v && typeof v === 'object' ? (v as SelMemory) : {};
})();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function persistSelMem() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const keys = Object.keys(selMem);
    if (keys.length > SEL_MAX) {
      keys
        .sort((a, b) => (selMem[a]!.at ?? 0) - (selMem[b]!.at ?? 0))
        .slice(0, keys.length - SEL_MAX)
        .forEach((k) => delete selMem[k]);
    }
    savePref(SEL_KEY, selMem);
  }, 200);
}

export function rememberedSelection(folderId: number, threadedMode: boolean): number | null {
  const e = selMem[folderId];
  const v = threadedMode ? e?.t : e?.f;
  return typeof v === 'number' ? v : null;
}

export function rememberSelection(folderId: number, threadedMode: boolean, id: number | null): void {
  const e = selMem[folderId] ?? { at: 0 };
  if (threadedMode) {
    if (id == null) delete e.t;
    else e.t = id;
  } else if (id == null) delete e.f;
  else e.f = id;
  e.at = Date.now();
  if (e.t == null && e.f == null) delete selMem[folderId];
  else selMem[folderId] = e;
  persistSelMem();
}

/** True while a folder's remembered item is being verified (the empty reader hides its hint). */
const [restorePending, setRestorePending] = createSignal(false);
export { restorePending, setRestorePending };

// Record selection changes made *within* a folder+mode (not the reset that comes with
// switching folder / mode / entering or leaving search, and nothing while searching).
createRoot(() => {
  let prevKey = '';
  createEffect(() => {
    const f = selectedFolderId();
    const th = threaded();
    const s = searchActive();
    // (Chats has a selection of its own: nothing chosen there is the folder's.)
    const mail = mainView() !== 'chats';
    const id = th ? selectedThreadId() : selectedMessageId();
    const key = `${f}|${th}|${s}|${mail}`;
    if (key !== prevKey) {
      prevKey = key;
      return;
    }
    if (f == null || s || !mail) return;
    rememberSelection(f, th, id);
  });
});
