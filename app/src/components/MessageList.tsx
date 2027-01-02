import { type JSX, batch, on, createEffect, createMemo, createSelector, createSignal, For, Match, onCleanup, onMount, Show, Switch, untrack } from 'solid-js';
import { createVirtualizer, defaultRangeExtractor, type Range } from '@tanstack/solid-virtual';
import { api, events, type Account, type Addr, type Folder, type ListSort, type MessageSummary, type SearchField, type ThreadSummary } from '../api';
import { createPagedList } from '../lib/messageList';
import { readAhead } from '../lib/body';
import { senderPictures } from '../lib/senderIcons';
import { Avatar } from './Avatar';
import { fmtWake } from './Snooze';
import { clock, dayStart, fmtNum, fmtSendAt, fmtSize, longDate, rowDate } from '../lib/format';
import {
  datePeriods,
  insertRow,
  labelDateCounts,
  layoutGroups,
  periodBounds,
  removeRows,
  startsGroup,
  startsThrough,
  STAND_IN,
  type Group,
  type Period,
} from '../lib/listGroups';
import { GROUP_NAMES, sizeGroup, sizeGroupOf } from '../lib/groupNames';
import { highlightParts, highlightRegex, parseQuery } from '../lib/query';
import {
  accounts,
  ALL_SEARCH_FIELDS,
  listSort,
  mainView,
  rememberedSelection,
  keepForMail,
  keptForMail,
  rememberSelection,
  setRestorePending,
  conversationScope,
  setConversationScope,
  includeTrash,
  folderById,
  searchActive,
  searchQuery,
  setSearchQuery,
  selectedMessageId,
  selectedThreadId,
  selectMessage,
  selectThread,
  selectFolderAtUnread,
  takeUnreadOnArrival,
  takeReveal,
  type Reveal,
  focusInConversation,
  revealRequest,
  revealMessage,
  listFilter,
  setListFilter,
  setSearchFilter,
  mutedAccount,
  searchTrash,
  searchTrashOnce,
  setSearchTrashOnce,
  filterOn,
  filterLabel,
  NO_FILTER,
  picked,
  setPicked,
  multiPicked,
  type QuickFilter,
} from '../state';
import { platform } from '../lib/platform';
import { ArchiveIcon, ChevronIcon, ClockIcon, DeleteForeverIcon, ForwardIcon, PaperclipIcon, ReadIcon, ReplyIcon, ShieldAlertIcon, StarFilledIcon, StarIcon, TrashIcon, UnreadIcon } from './Icons';
import { confirmDialog, useRowMenu, type ActionTarget } from './Actions';
import { pickedInfo, pickedTarget, pickedTargetShown, type Picked, type PickedRows } from './MultiPane';
import { contextMenuOpen } from './ContextMenu';
import { messageItems } from './BodyMenu';
import { fieldsLabel, scopeLabel } from './SearchOptions';
import { inSentence, intlLocale, t, parts } from '../locales';

/** What a swipe's bar draws. */
type SwipeIcon = 'trash' | 'forever' | 'archive' | 'read' | 'unread' | 'star' | 'unstar';
function SwipeGlyph(props: { icon: SwipeIcon }) {
  const size = 20;
  return (
    <Switch>
      <Match when={props.icon === 'trash'}><TrashIcon size={size} /></Match>
      <Match when={props.icon === 'forever'}><DeleteForeverIcon size={size} /></Match>
      <Match when={props.icon === 'archive'}><ArchiveIcon size={size} /></Match>
      <Match when={props.icon === 'read'}><ReadIcon size={size} /></Match>
      <Match when={props.icon === 'unread'}><UnreadIcon size={size} /></Match>
      <Match when={props.icon === 'star'}><StarIcon size={size} /></Match>
      <Match when={props.icon === 'unstar'}><StarFilledIcon size={size} /></Match>
    </Switch>
  );
}

/** A clock among the row's markers while a snooze is waiting to go off (its time on hover). */
function SnoozeMark(props: { until?: number | null }) {
  return (
    <Show when={(props.until ?? 0) > Date.now() / 1000}>
      <span class="snooze-mark" title={t('messageList.snoozedUntil', { when: new Date(props.until! * 1000).toLocaleString(intlLocale, clock({ dateStyle: 'medium', timeStyle: 'short' })) })}>
        <ClockIcon size={12} class="icon marker" />
      </span>
    </Show>
  );
}
import { toggleThreadedByKey, ViewMenuButton } from './ViewMenu';
import { SaveSearchButton } from './SaveSearch';
import { foldRequest } from '../lib/groupFolding';
import { TagDots } from './Tags';
import { AccountDot, climbToParent, FolderCrumbs, folderPathLabel } from './FolderSwitcher';
import { registerListNav, runAction, runShortcut } from '../lib/actions';
import { startMessageDrag } from '../lib/messageDrag';
import { newSwipe, swipeActsOnLift, swipeOffset, swipePast, swipeProgress, swipeSide, swipeStep, wheelPixels, swipeWait, SWIPE_LIFT_HOLD_MS, webkitGtkPace, type Swipe, type SwipeAction } from '../lib/swipe';
import { swipeFlip, swipeLeft, swipeOn, swipeRight } from '../lib/swipeActions';
import { commandFor, hint } from '../lib/shortcuts';
import { hideToast, showToast } from './Toast';
import { badgeFor, railOrder } from './Sidebar';

import { DRAG, windowActive } from '../lib/platform';

type Item = MessageSummary | ThreadSummary;

/** Keys that scroll whatever has focus. */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

export const ROW_HEIGHT = 72;
/** A group's header (a period, a sender…), drawn above its first row; it stays at the list's top
 *  while the group's rows go by under it. */
const GROUP_HEAD = 30;

/** The first day of the week here (0 Sunday, 1 Monday), for "Last week" and the like. */
const FIRST_DAY = (() => {
  try {
    const l = new Intl.Locale(navigator.language) as Intl.Locale & {
      weekInfo?: { firstDay: number };
      getWeekInfo?: () => { firstDay: number };
    };
    const info = l.getWeekInfo?.() ?? l.weekInfo;
    return info ? info.firstDay % 7 : 1;
  } catch {
    return 1;
  }
})();
/** Space above the first row and below the last, so they don't touch the list's edges. */
const LIST_PAD = 3;

/** The selected row's colours, set on the row itself (see styles.css, `.row:hover`): the
 *  selected background, and while the list has the focus the colours of its contents; grey
 *  while the window is in the background (keys go elsewhere). */
export function selectedRowVars(selected: boolean, active: boolean, away = false): Record<string, string> {
  if (!selected) return {};
  if (away) return { '--row-bg': 'var(--sel-bg-away)' };
  if (!active) return { '--row-bg': 'var(--sel-bg-inactive)' };
  return {
    '--row-bg': 'var(--sel-bg)',
    '--rs-text': 'var(--sel-text)',
    '--rs-muted': 'var(--sel-muted)',
    '--rs-chip-bg': 'rgba(255, 255, 255, 0.22)',
    '--rs-chip-fg': '#fff',
    '--rs-mark': 'rgba(255, 255, 255, 0.28)',
    '--rs-ring': '0 0 0 1.5px rgba(255, 255, 255, 0.85)',
  };
}

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT';
}

function SkeletonRow() {
  return (
    <div class="row-inner skeleton" aria-hidden="true">
      <div class="sk-line sk-a" />
      <div class="sk-line sk-b" />
      <div class="sk-line sk-c" />
    </div>
  );
}

/** Text with matched query words wrapped in <mark>. */
function Hl(props: { text: string; re: RegExp | null }) {
  return (
    <Show when={props.re} fallback={props.text}>
      <For each={highlightParts(props.text, props.re)}>{(p) => (p.hit ? <mark>{p.t}</mark> : p.t)}</For>
    </Show>
  );
}

/** "Sending…" / "Not sent" in place of the date for our own outgoing mail, or when it goes out
 *  (sent later, #26). */
export function SendState(props: { m: { sending: boolean; sendFailed: boolean; sendAt?: number | null }; fallback: JSX.Element; class?: string }) {
  return (
    <Show
      when={props.m.sending || props.m.sendFailed}
      fallback={
        <Show when={props.m.sendAt} fallback={props.fallback}>
          {(at) => (
            <span class={`send-state scheduled ${props.class ?? 'row-date'}`} title={t('sendLater.goesOut', { when: fmtSendAt(at()) })}>
              {t('sendLater.sends', { when: fmtWake(at()) })}
            </span>
          )}
        </Show>
      }
    >
      <span class={`send-state ${props.class ?? 'row-date'}`} classList={{ failed: props.m.sendFailed }}>
        {props.m.sendFailed ? t('messageList.notSent') : t('messageList.sending')}
      </span>
    </Show>
  );
}

/** Mail of ours (Sent, Drafts): its row names who it went to, as eM Client's "To" column. */
function oursFolder(folderId: number): boolean {
  const role = folderById(folderId)?.role;
  return role === 'sent' || role === 'drafts';
}

function recipientNames(to: Addr[]): string {
  return to.map((a) => a.name || a.addr).join(', ');
}

/** "To: Jane Doe, bob@example.org" in place of the sender. */
function ToLine(props: { to: Addr[]; re?: RegExp | null }) {
  return (
    <>
      <span class="row-to">{t('messageList.to')}</span> <Hl text={recipientNames(props.to)} re={props.re ?? null} />
    </>
  );
}

/** In All Mail, Important or Starred, a row says which folder its mail is otherwise in, as a
 *  search's results do (`elsewhere`, from the core). */
const elsewhereName = (id: number | null | undefined): string | undefined => (id != null ? folderById(id)?.displayName : undefined);
/** The account a folder belongs to. */
const accountOf = (folderId: number | null | undefined): Account | undefined => {
  const f = folderById(folderId ?? null);
  return f ? (accounts() ?? []).find((a) => a.id === f.accountId) : undefined;
};

function RowContent(props: {
  m: MessageSummary;
  re?: RegExp | null;
  subjRe?: RegExp | null;
  folderTag?: string;
  /** a search of every account: the account it's in, as its marker */
  account?: Account;
  showSize?: boolean;
  spam?: boolean;
}) {
  const to = () => (oursFolder(props.m.folderId) && props.m.to?.length ? props.m.to : null);
  return (
    <div class="row-inner" classList={{ 'with-avatar': senderPictures() }}>
      <span class="unread-dot" />
      <Show when={senderPictures()}>
        <Avatar
          name={to() ? to()![0]!.name : props.m.fromName}
          addr={to() ? to()![0]!.addr : props.m.fromAddr}
          vouched={!!to() || !!props.m.fromVouched}
          size={36}
          class="row-avatar"
          noPicture={props.spam}
        />
      </Show>
      <div class="row-line1">
        <span class="row-from">
          <Show when={to()} fallback={<Hl text={props.m.fromName || props.m.fromAddr} re={props.re ?? null} />}>
            {(t) => <ToLine to={t()} re={props.re} />}
          </Show>
        </span>
        <Show when={props.account}>{(a) => <AccountDot account={a()} size={14} />}</Show>
        <Show when={props.folderTag}>
          <span class="folder-tag">{props.folderTag}</span>
        </Show>
        <TagDots tags={props.m.tags ?? []} />
        <span class="row-icons">
          {/* Forged (#104): its domain's own check failed. */}
          <Show when={props.m.senderFailed}>
            <span class="row-forged" title={t('senderCheck.forgedRow', { domain: props.m.fromAddr.split('@')[1] ?? '' })}>
              <ShieldAlertIcon size={12} class="icon forged" />
            </span>
          </Show>
          <Show when={props.m.answered}>
            <ReplyIcon size={12} class="icon marker" />
          </Show>
          <Show when={props.m.forwarded}>
            <ForwardIcon size={12} class="icon marker" />
          </Show>
          <Show when={props.m.hasAttachments}>
            <PaperclipIcon size={13} class="icon clip" />
          </Show>
          <Show when={props.m.flagged}>
            <StarFilledIcon size={12} class="icon star" />
          </Show>
          <SnoozeMark until={props.m.snoozedUntil} />
        </span>
        <Show when={props.showSize}>
          <span class="row-size">{fmtSize(props.m.size ?? 0)}</span>
        </Show>
        <SendState m={props.m} fallback={<span class="row-date" title={longDate(props.m.date)}>{rowDate(props.m.date)}</span>} />
      </div>
      <div class="row-line2">
        <span class="row-subject">
          <Hl text={props.m.subject || t('common.noSubject')} re={props.subjRe ?? props.re ?? null} />
        </span>
        <Show when={props.m.snippet}>
          <span class="row-snippet"> — {props.m.snippet}</span>
        </Show>
      </div>
    </div>
  );
}

const FIELD_LABEL = (f: SearchField): string => t(`searchOptions.fields.${f}`);

/** The groups collapsed in each list (see `foldKey` in MessageList), while the app runs. */
const foldedGroups = new Map<string, Set<string>>();

export interface SearchSpec {
  /** null = every account */
  accountId: number | null;
  /** null = all folders of the account */
  folderId: number | null;
  query: string;
  /** null = all fields */
  fields: SearchField[] | null;
  /** Search options › Trash and Spam: a search of every folder finds what's only there too */
  trash: boolean;
  /** View options › Show (unread, starred, with attachments) */
  filter: QuickFilter;
  /** View options › Sort by (no group headings in results) */
  sort: ListSort;
}

function ThreadRowContent(props: { t: ThreadSummary; me: { name: string; email: string } | undefined; spam?: boolean; folderTag?: string }) {
  const people = () =>
    props.t.participants
      .map((p) => (props.me && (p === props.me.name || p.toLowerCase() === props.me.email.toLowerCase()) ? t('messageList.me') : p))
      .join(', ');
  // All of it ours (a conversation in Sent nobody answered yet): who it went to.
  const to = () => (people() === t('messageList.me') && props.t.to?.length ? props.t.to : null);
  return (
    <div class="row-inner" classList={{ 'with-avatar': senderPictures() }}>
      <span class="unread-dot" />
      <Show when={senderPictures()}>
        <Avatar
          name={to() ? to()![0]!.name : (props.t.participants[0] ?? null)}
          addr={to() ? to()![0]!.addr : (props.t.fromAddr ?? '')}
          vouched={!!to() || !!props.t.fromVouched}
          size={36}
          class="row-avatar"
          noPicture={props.spam}
        />
      </Show>
      <div class="row-line1">
        <span class="row-from">
          <Show when={to()} fallback={people() || t('messageList.noSender')}>
            {(t) => <ToLine to={t()} />}
          </Show>
        </span>
        <Show when={props.t.messageCount > 1}>
          <span class="thread-count">{props.t.messageCount}</span>
        </Show>
        <Show when={props.folderTag}>
          <span class="folder-tag">{props.folderTag}</span>
        </Show>
        <TagDots tags={props.t.tags ?? []} />
        <span class="row-icons">
          <Show when={props.t.answered}>
            <ReplyIcon size={12} class="icon marker" />
          </Show>
          <Show when={props.t.forwarded}>
            <ForwardIcon size={12} class="icon marker" />
          </Show>
          <Show when={props.t.hasAttachments}>
            <PaperclipIcon size={13} class="icon clip" />
          </Show>
          <Show when={props.t.flagged}>
            <StarFilledIcon size={12} class="icon star" />
          </Show>
          <SnoozeMark until={props.t.snoozedUntil} />
        </span>
        <SendState m={props.t} fallback={<span class="row-date" title={longDate(props.t.date)}>{rowDate(props.t.date)}</span>} />
      </div>
      <div class="row-line2">
        <span class="row-subject">{props.t.subject || t('common.noSubject')}</span>
        <Show when={props.t.snippet}>
          <span class="row-snippet"> — {props.t.snippet}</span>
        </Show>
      </div>
    </div>
  );
}

/**
 * Virtualized folder list. `threaded` is fixed for the component's lifetime
 * (the parent remounts on toggle): rows are conversations from `list_threads`
 * or single messages from `list_messages`.
 */
export function MessageList(props: {
  folder: Folder;
  threaded: boolean;
  onOpen: () => void;
  /** When set, this instance shows search results (flat messages) instead of the folder. */
  search?: SearchSpec;
}) {
  /** Search mode is fixed per instance; the spec itself changes while it stays mounted. */
  const search = !!props.search;
  const threaded = props.threaded && !search;
  const rowPrefix = search ? 'sr-row' : 'row';
  /** The spec whose results are on screen (swapped in together with the rows). */
  const [applied, setApplied] = createSignal<SearchSpec | undefined>(props.search);
  const plainIn = (f: SearchField) => {
    const fs = applied()?.fields;
    return !fs || fs.includes(f);
  };
  const hlRe = createMemo(() => {
    const sp = applied();
    return sp ? highlightRegex(sp.query, 'from', plainIn('sender')) : null;
  });
  const hlSubjRe = createMemo(() => {
    const sp = applied();
    return sp ? highlightRegex(sp.query, 'subject', plainIn('subject')) : null;
  });
  /** Nothing ticked in Match in, and plain words to look for: nothing is found. (Match in
   *  limits only plain words: `from:ann` alone still searches.) */
  const noFields = (sp: SearchSpec | undefined) =>
    sp?.fields?.length === 0 && parseQuery(sp.query).some((t) => t.field === 'any' && !t.neg);
  /** Results opened while a search is filtered (View options › Show): kept whatever the filter
   *  says, as in a folder (see `kept` below). Begins again with each new search. */
  const searchKept = new Set<number>();
  /** A search of every folder leaves out what's only in Trash or Spam, unless Search options
   *  › Trash and Spam is ticked (a search of one folder shows all of its own). */
  const hidesTrash = (sp: SearchSpec) => sp.folderId == null && !sp.trash;
  const searchFilter = (sp: SearchSpec) =>
    filterOn(sp.filter)
      ? { ...sp.filter, keep: [...searchKept], hideTrash: hidesTrash(sp) }
      : hidesTrash(sp)
        ? { hideTrash: true }
        : null;
  /** How many more each search found only in Trash or Spam (for the line under its count). */
  const [inTrash, setInTrash] = createSignal(new WeakMap<SearchSpec, number>(), { equals: false });
  const searchFetcher = (sp: SearchSpec) => (offset: number, limit: number) =>
    noFields(sp)
      ? Promise.resolve({ total: 0, items: [] as Item[] })
      : api
          .searchMessages(sp.accountId, sp.folderId, sp.query, offset, limit, sp.fields, searchFilter(sp), sp.sort ?? 'received')
          .then((r) => {
            // Counted with the first page only.
            if (offset === 0 && inTrash().get(sp) !== (r.hiddenTrash ?? 0)) setInTrash((m) => m.set(sp, r.hiddenTrash ?? 0));
            return { total: r.total, items: r.messages as Item[] };
          });
  /** Found only in Trash or Spam and left out, for the search on screen. */
  const trashLeftOut = () => {
    const sp = applied();
    return sp ? (inTrash().get(sp) ?? 0) : 0;
  };
  const selectedId = threaded ? selectedThreadId : selectedMessageId;
  const select = (it: Item) => (threaded ? selectThread(it as ThreadSummary) : selectMessage(it as MessageSummary));
  let scrollEl!: HTMLDivElement;
  const [selIndex, setSelIndex] = createSignal(-1);
  /** The keyboard is in the list (the selected row shows in the accent colour then). */
  const [listFocused, setListFocused] = createSignal(false);
  /** Set when keyboard moves onto a row whose page hasn't loaded yet. */
  let pendingSelect = false;

  /** First visible message before a live update; used to keep the viewport visually still. */
  let anchor: { id: number; index: number; off: number } | null = null;

  const folderId = props.folder.id;
  /** Fixed for the component's life: the parent remounts the list when it changes. */
  const sort = search ? 'received' : untrack(listSort);
  /** The quick filter, fixed like the sort (the parent remounts the list when it changes). */
  const quick = search ? NO_FILTER : untrack(listFilter);
  const filtered = filterOn(quick);
  /** As the core takes it: with every item opened since the list mounted kept whatever the
   *  filter says (an unread one opened becomes read and stays). Only ever added to, and one
   *  opened from the list already matched it, so every page and the groups agree on the rows
   *  whenever they were fetched. One opened from elsewhere (not in the rows) reloads them. */
  const kept = new Set<number>();
  const filterArg = () => (filtered ? { ...quick, keep: [...kept] } : undefined);
  if (filtered) {
    const first = untrack(selectedId);
    if (first != null) kept.add(first);
    createEffect(
      on(
        selectedId,
        (id) => {
          if (id == null || kept.has(id)) return;
          kept.add(id);
          if (model.indexOfId(id) < 0) {
            model.invalidate();
            refreshGroups();
          }
        },
        { defer: true },
      ),
    );
  }
  const fetcher = props.search
    ? searchFetcher(props.search)
    : threaded
    ? (offset: number, limit: number) =>
        // Options read at fetch time; a change invalidates the pages (effect below).
        api
          .listThreads(folderId, offset, limit, conversationScope(), includeTrash(), filterArg())
          .then((r) => ({ total: r.total, items: r.threads as Item[] }))
    : (offset: number, limit: number) =>
        api.listMessages(folderId, offset, limit, sort, filterArg()).then((r) => ({ total: r.total, items: r.messages as Item[] }));

  // ---- groups: headers above the first row of each (search results have none)

  // A stand-in header until the groups are counted (see `STAND_IN`).
  const [groups, setGroups] = createSignal<Group[]>(STAND_IN);
  let periods: Period[] = [];
  let groupsGen = 0;
  // Collapsible groups. A collapsed group keeps one slot in the list, its header alone; its
  // rows are skipped. The virtual list counts slots ("view" indexes); everything else keeps the
  // rows' own indexes (the model's), translated here.
  /** The list's order: a folder's is fixed for the list's life; search results take the
   *  search's (View options › Sort by), which can change with the list mounted. */
  const sortNow = (): ListSort => (search ? (applied()?.sort ?? 'received') : sort);
  // Remembered while the app runs, per folder, view and order (search results: per order), so a
  // folder comes back as it was left.
  const foldKey = () => (search ? `search|${sortNow()}` : `${folderId}|${threaded ? 't' : 'm'}|${sort}`);
  const [collapsed, setCollapsedSig] = createSignal<Set<string>>(new Set(foldedGroups.get(untrack(foldKey)) ?? []));
  const setCollapsed = (next: Set<string>) => {
    foldedGroups.set(untrack(foldKey), next);
    setCollapsedSig(next);
  };
  // Search results sorted another way: that order's.
  createEffect(on(foldKey, (k) => setCollapsedSig(new Set(foldedGroups.get(k) ?? [])), { defer: true }));
  const isCollapsed = (g: Group | undefined) => !!g && !g.standIn && collapsed().has(g.label);
  function toggleGroup(g: Group, all = false) {
    if (g.standIn) return;
    // The header clicked stays where it is: in its place, or at the list's top with its group's
    // rows gone by (or pushed out by the next header, as much as it was).
    const y = headTop(g) - scrollEl.scrollTop;
    const shown = Math.max(y, Math.min(0, y + groupHeight(g) - GROUP_HEAD));
    const next = new Set(collapsed());
    const close = !next.has(g.label);
    for (const x of all ? groups() : [g]) {
      if (close) next.add(x.label);
      else next.delete(x.label);
    }
    setCollapsed(next);
    const top = headTop(g) - shown;
    if (top !== scrollEl.scrollTop) scrollEl.scrollTop = top;
  }
  // View options › Collapse / Expand all groups: the list on screen (not the folder's, hidden
  // behind search results).
  createEffect(
    on(
      foldRequest,
      (r) => {
        if (!r || scrollEl?.closest('.list-layer.hidden')) return;
        setCollapsed(r.collapse ? new Set(groups().map((g) => g.label)) : new Set<string>());
      },
      { defer: true },
    ),
  );
  /** Slots in the list: the rows, less those of collapsed groups (each keeps its header's). */
  const viewCount = () => groups().reduce((n, g) => (isCollapsed(g) ? n - (g.count - 1) : n), count());
  /** The row (model index) at list slot `v`: a collapsed group's slot is its first row. */
  function viewToModel(v: number): number {
    let shift = 0;
    for (const g of groups()) {
      const at = g.start - shift;
      if (v < at) break;
      if (isCollapsed(g)) {
        if (v === at) return g.start;
        shift += g.count - 1;
      }
    }
    return v + shift;
  }
  /** The slot row `i` is in (a collapsed group's rows: its header's slot). */
  function modelToView(i: number): number {
    let shift = 0;
    for (const g of groups()) {
      if (g.start > i) break;
      if (isCollapsed(g)) {
        if (i < g.start + g.count) return g.start - shift;
        shift += g.count - 1;
      }
    }
    return i - shift;
  }
  /** The collapsed group row `i` is in, if any. */
  const collapsedAt = (i: number) => groups().find((g) => isCollapsed(g) && i >= g.start && i < g.start + g.count);
  /** The next row from `i` in direction `dir` that shows (past collapsed groups). */
  function stepRow(i: number, dir: 1 | -1): number {
    let j = i + dir;
    for (let g = collapsedAt(j); g; g = collapsedAt(j)) j = dir > 0 ? g.start + g.count : g.start - 1;
    return Math.max(0, Math.min(count() - 1, j)) === j ? j : i;
  }
  function scrollToRow(i: number, opts: { align: 'auto' | 'center' }) {
    // Up to it: to below its group's header, which is over it (its own, or the one staying at the top).
    const top = rowTop(i) - GROUP_HEAD - LIST_PAD;
    if (opts.align === 'auto' && top < scrollEl.scrollTop) virt.scrollToOffset(top);
    else virt.scrollToIndex(modelToView(i), opts);
  }
  /** Is any of row `i` out of sight, or under the header at the list's top? */
  const rowHidden = (i: number) => {
    const top = rowTop(i);
    return top - GROUP_HEAD < scrollEl.scrollTop || top + ROW_HEIGHT > scrollEl.scrollTop + scrollEl.clientHeight;
  };
  /** Top of row `i`'s own content (below its group's header, if it starts one). */
  const rowTop = (i: number) => {
    const before = groups().reduce((n, g) => (isCollapsed(g) && g.start + g.count <= i ? n + 1 : n), 0);
    return LIST_PAD + (modelToView(i) - before) * ROW_HEIGHT + GROUP_HEAD * startsThrough(groups(), i);
  };
  /** Top of a group's header, in its place above the first row. */
  const headTop = (g: Group) => rowTop(g.start) - GROUP_HEAD;
  /** A group's header and rows: how far its header stays at the list's top. (The stand-in's: them all.) */
  const groupHeight = (g: Group) => GROUP_HEAD + (isCollapsed(g) ? 0 : (g.standIn ? count() : g.count) * ROW_HEIGHT);
  /** The row at height `y` in the list. */
  function rowAt(y: number): number {
    let lo = 0;
    let hi = Math.max(0, count() - 1);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (rowTop(mid) - (startsGroup(groups(), mid) ? GROUP_HEAD : 0) <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  /** Put in new groups without moving what's on screen (unless at the top: new mail shows). */
  function applyGroups(next: Group[]) {
    const y = scrollEl?.scrollTop ?? 0;
    const i = y > 0 ? rowAt(y) : -1;
    const off = i >= 0 ? y - rowTop(i) : 0;
    setGroups(next);
    virt.measure();
    if (i >= 0) scrollEl.scrollTop = rowTop(i) + off;
  }
  function refreshGroups() {
    const g = ++groupsGen;
    const by = sortNow();
    periods = by === 'received' ? datePeriods(new Date(), GROUP_NAMES, FIRST_DAY, intlLocale) : [];
    // Search results are grouped too, by the search's own counts.
    const sp = search ? untrack(applied) : undefined;
    const counts = sp
      ? noFields(sp)
        ? Promise.resolve([])
        : api.searchGroups(sp.accountId, sp.folderId, sp.query, sp.fields, searchFilter(sp), by, periodBounds(periods))
      : api.listGroups(folderId, threaded, by, periodBounds(periods), filterArg());
    if (search && !sp) return;
    counts
      .then((res) => {
        if (g !== groupsGen) return;
        const named =
          by === 'received'
            ? labelDateCounts(periods, res.map((r) => r.count), GROUP_NAMES.older)
            : res.map((r) => ({ label: by === 'size' && r.label ? sizeGroup(r.label) : r.label || (by === 'from' ? t('messageList.noSender') : t('messageList.noRecipients')), count: r.count }));
        applyGroups(layoutGroups(named));
      })
      .catch((e) => console.error(search ? 'search_groups' : 'list_groups', e));
  }
  /** The group a row belongs in, by what it's grouped by (to put an undone row back). */
  function groupLabel(it: Item): string | undefined {
    const sort = sortNow();
    if (sort === 'from') return (it as MessageSummary).fromName || (it as MessageSummary).fromAddr;
    if (sort === 'size') return sizeGroupOf((it as MessageSummary).size ?? 0);
    if (sort === 'received') return periods.find((p) => it.date >= p.from)?.label ?? GROUP_NAMES.older;
    return undefined;
  }

  const model = createPagedList<Item>(search ? null : folderId, fetcher, {
    onReset() {
      // New search results applied: top of list, keep selection only if still present.
      if (pendingSpec) setApplied(pendingSpec);
      pendingSelect = false;
      scrollEl.scrollTop = 0;
      // New results: their groups (a stand-in header until they come).
      if (search) {
        setGroups(STAND_IN);
        refreshGroups();
      }
      const id = untrack(selectedId);
      const k = id == null ? -1 : model.indexOfId(id);
      setSelIndex(k);
      const sp = pendingSpec ?? untrack(() => props.search);
      if (id != null && k < 0 && sp) keepIfFound(sp, id);
    },
    onInvalidate() {
      anchor = null;
      refreshGroups();
      if (scrollEl.scrollTop <= 0) return; // at the top: let new mail appear
      const index = rowAt(scrollEl.scrollTop);
      const m = model.row(index);
      if (m) anchor = { id: m.id, index, off: scrollEl.scrollTop - rowTop(index) };
    },
    onPageLoaded() {
      untrack(() => {
        if (anchor) {
          const j = model.indexOfId(anchor.id);
          if (j >= 0) {
            if (j !== anchor.index) scrollEl.scrollTop = rowTop(j) + anchor.off;
            anchor = null;
          }
        }
        // Keep selection pinned to the same message id.
        const id = selectedId();
        if (id == null) return;
        if (model.row(selIndex())?.id === id) return;
        const k = model.indexOfId(id);
        if (k >= 0) setSelIndex(k);
      });
    },
  });

  /** Ids of results lo..lo+n-1 of the search on screen, from the core (rows not loaded yet). */
  const searchIds = (lo: number, n: number): Promise<number[]> => {
    const sp = untrack(applied);
    if (!sp || noFields(sp)) return Promise.resolve([]);
    return api.searchIds(sp.accountId, sp.folderId, sp.query, sp.fields, searchFilter(sp), sp.sort ?? 'received', lo, n);
  };
  /** Spec of the reset in flight; becomes `applied` when its rows land. */
  let pendingSpec: SearchSpec | undefined;
  if (search) {
    // Spec changed (query / scope / fields / account): keep old rows until the new ones land.
    let lastKey = JSON.stringify(props.search);
    createEffect(() => {
      const sp = props.search;
      const key = JSON.stringify(sp);
      if (!sp || key === lastKey) return;
      lastKey = key;
      searchKept.clear();
      // Picked among the old results: not among the new.
      setPicked([]);
      untrack(() => model.reset(searchFetcher(sp)));
      pendingSpec = sp;
    });
    // One opened from the results stays when reading it (or unstarring it) takes it out of the
    // filter.
    createEffect(
      on(
        selectedId,
        (id) => {
          if (id != null && model.indexOfId(id) >= 0) searchKept.add(id);
        },
        { defer: true },
      ),
    );
    // The first results too (later ones go through onReset): the message open from before the
    // search stays only if it's among them; else the reader empties, not showing mail the
    // search didn't find.
    let first = true;
    createEffect(() => {
      if (!first || model.state.total == null) return;
      first = false;
      untrack(() => {
        const id = selectedId();
        const sp = props.search;
        if (id != null && sp && model.indexOfId(id) < 0) keepIfFound(sp, id);
      });
    });
  }
  /** The open message isn't in the rows loaded so far: the core says whether the search found
   *  it (it stays, selected where it is) or not (the reader empties; with `moveOn`, after an
   *  own action took it out of the results, the result now in its place `was` opens, as in a
   *  folder). */
  let lookGen = 0;
  function keepIfFound(sp: SearchSpec, id: number, moveOn = false, was = -1) {
    const g = ++lookGen;
    if (noFields(sp)) return void selectMessage(null);
    void api.searchIndexOf(sp.accountId, sp.folderId, sp.query, sp.fields, searchFilter(sp), sp.sort ?? 'received', id).then(
      async (i) => {
        if (g !== lookGen || untrack(selectedId) !== id) return;
        if (i != null) return void setSelIndex(i);
        if (!moveOn || was < 0) return void selectMessage(null);
        // The result now in its place (or the last), from the core: the rows on screen are
        // still being fetched again.
        const at = (k: number) => api.searchMessages(sp.accountId, sp.folderId, sp.query, k, 1, sp.fields, searchFilter(sp), sp.sort ?? 'received');
        let r = await at(was);
        let k = was;
        if (!r.messages.length && r.total > 0) r = await at((k = r.total - 1));
        if (g !== lookGen || untrack(selectedId) !== id) return;
        const next = r.messages[0];
        if (!next) return void selectMessage(null);
        setSelIndex(k);
        select(next as Item);
      },
      () => {},
    );
  }
  // Before the first page answers, show a plausible number of skeleton rows.
  if (threaded) {
    // Summaries depend on the conversation options: refetch visible pages, keep scroll + selection.
    createEffect(on([conversationScope, includeTrash], () => model.invalidate(), { defer: true }));
  }

  const count = () => model.state.total ?? (search ? 0 : threaded ? Math.min(props.folder.total, 40) : props.folder.total);
  const me = () => {
    const a = (accounts() ?? []).find((x) => x.id === props.folder.accountId);
    return a ? { name: a.displayName, email: a.email } : undefined;
  };

  /** The slots to draw: those on screen (and some around them), and the one the first of them has
   *  its group's header in, which can be far above. (Another function when the groups change, so
   *  the virtual list asks again.) */
  const slotsToDraw = createMemo(() => {
    const all = groups();
    collapsed(); // (a folded group is one slot)
    return (range: Range) => {
      const slots = defaultRangeExtractor(range);
      if (!slots.length) return slots;
      const g = all[startsThrough(all, viewToModel(slots[0]!)) - 1];
      const head = g ? modelToView(g.start) : slots[0]!;
      return head < slots[0]! ? [head, ...slots] : slots;
    };
  });
  const virt = createVirtualizer({
    get count() {
      return viewCount();
    },
    getScrollElement: () => scrollEl,
    estimateSize: (v) => {
      const g = startsGroup(groups(), viewToModel(v));
      return isCollapsed(g) ? GROUP_HEAD : ROW_HEIGHT + (g ? GROUP_HEAD : 0);
    },
    paddingStart: LIST_PAD,
    paddingEnd: LIST_PAD,
    // …and keyboard moves / scrollToIndex keep that space visible at either end
    scrollPaddingStart: LIST_PAD,
    scrollPaddingEnd: LIST_PAD,
    overscan: 10,
    get rangeExtractor() {
      return slotsToDraw();
    },
  });
  /** The slot drawn only for its header (`slotsToDraw`), if there's one: its row is far above. */
  const headOnly = createMemo(() => {
    const [a, b] = virt.getVirtualItems();
    return a && b && b.index > a.index + 1 ? a.index : -1;
  });

  {
    refreshGroups();
    // Periods move on at midnight.
    createEffect(on(dayStart, () => refreshGroups(), { defer: true }));
  }

  // Collapsing or opening a group changes the slots' sizes.
  createEffect(on(collapsed, () => virt.measure(), { defer: true }));

  // The rows on screen, to fetch: not those of collapsed groups between them (a collapsed
  // group shows its header alone; "Collapse all" can put most of a folder between two of them).
  createEffect(() => {
    const items = virt.getVirtualItems();
    const rows: number[] = [];
    for (const it of items) {
      if (it.index === headOnly()) continue;
      const i = viewToModel(it.index);
      if (!isCollapsed(startsGroup(groups(), i))) rows.push(i);
    }
    if (!rows.length && items.length) rows.push(viewToModel(items[0]!.index));
    untrack(() => model.setVisibleRows(rows));
  });

  // Resolve a pending keyboard selection once its page arrives.
  createEffect(() => {
    const i = selIndex();
    const m = model.row(i);
    if (pendingSelect && m) {
      pendingSelect = false;
      select(m);
    }
  });

  // The rows beside the open one, likely opened next (the older one first, which archiving or
  // deleting opens too): read ahead, so they show at once.
  createEffect(() => {
    if (multiPicked() || search !== searchActive()) return;
    const i = selIndex();
    if (selectedId() == null || model.row(i)?.id !== selectedId()) return;
    const near = [model.row(i + 1), model.row(i - 1)].filter((r) => !!r);
    readAhead(near.map((r) => (threaded ? (r as ThreadSummary).latestMessageId : r.id)));
  });

  const isSelected = createSelector(selectedId);
  const rowMenu = useRowMenu();
  /** The row a right-click menu is up for: ringed (inline, as `rowHead`), as it needn't be the open one. */
  const [menuRow, setMenuRow] = createSignal<number | null>(null);
  createEffect(() => {
    if (!contextMenuOpen()) setMenuRow(null);
  });
  /** Right-click on a row: the action bar's for it (or for all those picked with it, if it's one
   *  of them), and its own items. Nothing else opens. */
  function openRowMenu(e: MouseEvent, el: HTMLElement, it: MessageSummary | ThreadSummary) {
    e.preventDefault();
    e.stopPropagation();
    const several = multiPicked() && picked().has(it.id);
    const items = several ? [...picked()] : [it.id];
    const id = threaded ? (it as ThreadSummary).latestMessageId : it.id;
    const toTarget = (i: Picked): ActionTarget => {
      if (several) return pickedTarget(i, items);
      const n = i.ids.indexOf(id);
      return {
        ids: i.ids,
        folderId: i.folderId,
        spread: i.spread,
        anyUnread: i.anyUnread,
        starId: id,
        starred: it.flagged,
        replyId: id,
        replyMessage: { subject: i.subjects[n] ?? it.subject, size: i.sizes[n] ?? 0 },
        // The open one: the next opens in its place, as from the bar; another leaves it open.
        advance: !multiPicked() && isSelected(it.id),
        tagSets: i.tagSets,
        snoozedUntil: i.snoozedUntil,
      };
    };
    // Several picked: the pane beside has them loaded already. Else they're asked for now, as
    // the menu opens, and what's chosen waits for them (they're nearly always in by then).
    const loaded = several ? pickedTargetShown(!!props.search) : null;
    const k: PickedRows = props.search
      ? { search: true, scope: props.search.folderId, items, threaded: false }
      : { search: false, folderId, items, threaded };
    const ready = loaded ? undefined : pickedInfo(k).then((i) => (i && i.ids.length ? toTarget(i) : null));
    // What the menu shows the row has: its folder (Delete forever, Not spam, tags and snooze),
    // whether it's unread and starred, and whether there's one to answer.
    const shown: ActionTarget = loaded ?? {
      ids: [],
      folderId: props.search ? (it as MessageSummary).folderId : folderId,
      anyUnread: !!it.unread,
      starId: id,
      starred: it.flagged,
      replyId: several ? null : id,
      advance: false,
      tagSets: [],
      snoozedUntil: null,
      ...(several ? { forwardAll: () => {} } : {}),
    };
    rowMenu.open(e, el, shown, messageItems(id, threaded && !props.search && !several ? (it as ThreadSummary) : null, !several), ready);
    setMenuRow(it.id);
  }
  /** Shown as selected: the rows picked together, or else the open one. */
  const shownSelected = (id: number) => (multiPicked() ? picked().has(id) : isSelected(id));
  const shownAt = (i: number) => {
    const r = model.row(i);
    return !!r && shownSelected(r.id);
  };
  /** A selected row's corners: square where the row beside it is selected too, so a run of
   *  them is one block, rounded at its ends (a group's header ends a run). */
  const rowRadius = (i: number): Record<string, string> => {
    if (!multiPicked() || !shownAt(i)) return {};
    const up = !startsGroup(groups(), i) && shownAt(i - 1);
    const down = !startsGroup(groups(), i + 1) && shownAt(i + 1);
    if (!up && !down) return {};
    return { '--row-radius': `${up ? 0 : 8}px ${up ? 0 : 8}px ${down ? 0 : 8}px ${down ? 0 : 8}px` };
  };
  /** Of several picked, the end ⇧-arrows and ⇧-click move (the other stays where it was
   *  clicked): ringed, while the keys come here. */
  const rowHead = (i: number): Record<string, string> =>
    menuRow() != null && model.row(i)?.id === menuRow()
      ? { '--row-head': 'inset 0 0 0 2px var(--accent)' }
      : multiPicked() && i === selIndex() && listFocused() && windowActive() && shownAt(i)
        ? { '--row-head': 'inset 0 0 0 2px var(--sel-head)' }
        : {};

  // ---- picking several rows: ⌘/Ctrl-click one more, ⇧-click a range, ⇧-arrows extend it,
  // Select All takes every row (most not loaded: their ids come from the core). Search results
  // too: always messages, each acted on in its own folder (see MultiPane).

  /** Where ⇧ ranges start: the row clicked last without ⇧ (-1 after a move by key: the open row). */
  let anchorIdx = -1;
  const modKey = (e: MouseEvent | KeyboardEvent) => (platform === 'macos' ? e.metaKey : e.ctrlKey);
  /** Ids of rows lo..hi (inclusive): from the loaded pages, else from the core. */
  async function idsBetween(lo: number, hi: number): Promise<number[]> {
    const out: number[] = [];
    for (let k = lo; k <= hi; k++) {
      const m = model.row(k);
      if (!m) return search ? searchIds(lo, hi - lo + 1) : api.listItemIds(folderId, threaded, sort, filterArg(), lo, hi - lo + 1);
      out.push(m.id);
    }
    return out;
  }
  /** The ids picked now: those picked together, or the open row alone. */
  const pickedNow = (): Set<number> => {
    if (multiPicked()) return new Set(picked());
    const id = untrack(selectedId);
    return new Set(id != null ? [id] : []);
  };
  function togglePick(i: number) {
    const m = model.row(i);
    if (!m) return;
    const next = pickedNow();
    if (next.has(m.id)) next.delete(m.id);
    else next.add(m.id);
    anchorIdx = i;
    if (next.size >= 2) {
      setPicked(next);
      setSelIndex(i);
    } else {
      // Back to one: it's the open one.
      setPicked([]);
      const only = [...next][0];
      const k = only != null ? model.indexOfId(only) : -1;
      if (k >= 0) selectIndex(k, false);
    }
  }
  async function pickRange(i: number, add: boolean) {
    const a = anchorIdx >= 0 ? anchorIdx : Math.max(0, selIndex());
    const ids = await idsBetween(Math.min(a, i), Math.max(a, i));
    const next = add ? pickedNow() : new Set<number>();
    for (const id of ids) next.add(id);
    setSelIndex(i);
    if (next.size >= 2) setPicked(next);
    else selectIndex(i, false);
  }
  async function pickAll() {
    const n = count();
    if (n < 2) return;
    setPicked(search ? await searchIds(0, Math.max(n, 1_000_000)) : await api.listItemIds(folderId, threaded, sort, filterArg(), 0, Math.max(n, 1_000_000)));
  }
  /** A click on a group's header: all its rows, picked together. */
  async function pickGroup(g: Group) {
    if (g.standIn) return;
    scrollEl.focus({ preventScroll: true });
    const ids = await idsBetween(g.start, g.start + g.count - 1);
    anchorIdx = g.start;
    if (ids.length >= 2) {
      setPicked(ids);
      setSelIndex(g.start);
    } else selectIndex(g.start, false);
  }
  /** Its header's trash: every message in the group, after saying how many. */
  async function deleteGroup(g: Group) {
    if (g.standIn) return;
    const items = await idsBetween(g.start, g.start + g.count - 1);
    const info = await api.selectionInfo(folderId, items, threaded);
    const n = info.ids.length;
    if (n === 0) return;
    const forever = props.folder.role === 'trash' || props.folder.role === 'junk';
    if (forever || n > 1) {
      const ok = await confirmDialog(
        forever ? t('messageList.deleteGroupForever', { count: n, name: g.label }) : t('messageList.deleteGroupConfirm', { count: n, name: g.label }),
        forever ? t('messageList.deleteForever') : t('messageList.deleteButton', { count: n }),
      );
      if (!ok) return;
    }
    await runAction({ kind: forever ? 'deleteForever' : 'trash' }, { ids: info.ids, folderId, advance: false, items });
  }

  // The list goes (another folder, sort, filter): so does what was picked in it.
  onCleanup(() => setPicked([]));
  // What was picked in the folder isn't among the results.
  if (search) setPicked([]);

  function selectIndex(i: number, scroll = true) {
    const n = count();
    if (n === 0) return;
    const idx = Math.max(0, Math.min(n - 1, i));
    setSelIndex(idx);
    const m = model.row(idx);
    if (m) {
      pendingSelect = false;
      select(m);
    } else {
      pendingSelect = true;
    }
    if (scroll) scrollToRow(idx, { align: 'auto' });
  }

  function pageRows() {
    return Math.max(1, Math.floor(scrollEl.clientHeight / ROW_HEIGHT) - 1);
  }

  /** Select row `idx`, expected to hold `id` (from the core): scrolls only if it's off screen. */
  async function goTo(idx: number, id: number) {
    const reveal = (i: number) => {
      if (rowHidden(i)) scrollToRow(i, { align: 'center' });
    };
    setSelIndex(idx);
    if (idx < count()) reveal(idx);
    let m = await model.rowAt(idx);
    let k = idx;
    if (m?.id !== id) {
      // the list shifted meanwhile: find it nearby
      k = model.indexOfId(id);
      m = k >= 0 ? model.row(k) : undefined;
    }
    if (!m) return;
    setSelIndex(k);
    select(m);
    queueMicrotask(() => reveal(k));
  }

  // A second N/P within this time confirms moving on to the next folder with unread mail.
  const CROSS_CONFIRM_MS = 5000;
  let crossing: { folderId: number; back: boolean; until: number; toast: number } | null = null;

  /** N: the next unread item below the selection, wrapping to the top; with `back` (P) the
   *  previous one above it, wrapping to the bottom (Thunderbird's N and P). */
  async function nextUnread(back = false) {
    const cur = untrack(selectedId);
    if (search) {
      // Results: look through what's loaded.
      const n = count();
      const from = selIndex() < 0 && back ? n : selIndex();
      for (let step = 1; step <= n; step++) {
        const i = (from + (back ? -step : step) + n) % n;
        const m = model.row(i);
        if (m?.unread && m.id !== cur) return selectIndex(i);
      }
      return;
    }
    const hit = await api.nextUnread(folderId, cur, threaded, back, sort, filterArg());
    if (hit && hit.id !== cur) {
      crossing = null;
      await goTo(hit.index, hit.id);
      return;
    }
    // Nothing else unread here: on to the next folder with unread mail, in the rail's order
    // (across accounts, wrapping), after a second press, like Thunderbird's "Advance to…?".
    // A muted account's folders are passed by (#110), unless it's the one this folder is in.
    const order = railOrder();
    const at = order.findIndex((f) => f.id === folderId);
    let next: Folder | undefined;
    for (let s = 1; s < order.length; s++) {
      const f = order[(at + (back ? -s : s) + order.length * 2) % order.length]!;
      if (f.accountId !== props.folder.accountId && mutedAccount(f.accountId)) continue;
      if (f.id !== folderId && f.role !== 'drafts' && badgeFor(f) > 0) {
        next = f;
        break;
      }
    }
    if (!next) {
      crossing = null;
      showToast({ kind: 'ok', text: t('messageList.noUnread'), ms: 2500 });
      return;
    }
    const target = next;
    const go = () => {
      if (crossing) hideToast(crossing.toast);
      crossing = null;
      selectFolderAtUnread(target.id, back);
    };
    if (crossing && crossing.folderId === target.id && crossing.back === back && Date.now() < crossing.until) {
      go();
      return;
    }
    const otherAccount = target.accountId !== props.folder.accountId;
    const where = `${otherAccount ? `${accounts()?.find((a) => a.id === target.accountId)?.email ?? ''} › ` : ''}${folderPathLabel(target)}`;
    const key = hint(back ? 'prev-unread' : 'next-unread').split(' / ')[0] || (back ? 'P' : 'N');
    const toast = showToast({
      kind: 'ok',
      text: t('messageList.noMoreUnread', { key, where, count: target.unread }),
      action: { label: t('messageList.go'), run: go },
      ms: CROSS_CONFIRM_MS,
    });
    crossing = { folderId: target.id, back, until: Date.now() + CROSS_CONFIRM_MS, toast };
  }

  function onKey(e: KeyboardEvent) {
    if (e.defaultPrevented || e.altKey) return;
    if (isTypingTarget(e.target)) return;
    // In the reader the scrolling keys scroll the message (letter keys still work there).
    if (SCROLL_KEYS.has(e.key) && e.target instanceof Element && (e.target.matches('iframe, .reader') || e.target.closest('.plain, .conv-scroll, .reader-scroll')))
      return;
    // Enter/Space on a focused button, link or menu item activates it (popup triggers, toolbar…).
    if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof Element && e.target.closest('button, a[href], summary, [role="button"], [role^="menuitem"], [role="option"]')) return;
    if (document.querySelector('.modal-backdrop')) return;
    if (mainView() !== 'mail') return; // the address book, or Chats' list, is over the list
    // Only one list drives the keyboard: results while searching, the folder otherwise.
    if (!!search !== searchActive()) return;
    // The sender panel has its own keys.
    if (e.target instanceof Element && e.target.closest('.sender-pane')) return;
    const cur = selIndex();
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && e.shiftKey && !e.metaKey && !e.ctrlKey) {
      // ⇧-arrows: the range from the anchor to the next row.
      e.preventDefault();
      if (anchorIdx < 0) anchorIdx = Math.max(0, cur);
      const to = cur < 0 ? 0 : stepRow(cur, e.key === 'ArrowDown' ? 1 : -1);
      void pickRange(to, false);
      scrollToRow(to, { align: 'auto' });
      return;
    }
    if (modKey(e) && !e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      void pickAll();
      return;
    }
    if (multiPicked() && e.key === 'Escape') {
      e.preventDefault();
      setPicked([]);
      return;
    }
    // Keys come from the keymap (lib/shortcuts.ts), remappable in Settings.
    const command = commandFor(e);
    // A move without ⇧ is where ⇧ ranges start from next, as a click is.
    if (command && ['next', 'prev', 'first', 'last', 'page-down', 'page-up', 'next-unread', 'prev-unread'].includes(command)) anchorIdx = -1;
    // Moving on leaves the rows picked together (the open one moves as before).
    if (multiPicked() && command && ['next', 'prev', 'first', 'last', 'page-down', 'page-up', 'open'].includes(command)) {
      anchorIdx = -1;
      setPicked([]);
    }
    switch (command) {
      case 'next':
        selectIndex(cur < 0 ? 0 : stepRow(cur, 1));
        break;
      case 'prev':
        selectIndex(cur < 0 ? 0 : stepRow(cur, -1));
        break;
      case 'next-unread':
        void nextUnread();
        break;
      case 'prev-unread':
        void nextUnread(true);
        break;
      case 'first':
        selectIndex(0);
        break;
      case 'last':
        selectIndex(count() - 1);
        break;
      case 'page-down':
        selectIndex((cur < 0 ? 0 : cur) + pageRows());
        break;
      case 'page-up':
        selectIndex((cur < 0 ? 0 : cur) - pageRows());
        break;
      case 'open':
        if (cur < 0) selectIndex(0);
        props.onOpen();
        break;
      case 'threaded':
        if (search) return;
        untrack(toggleThreadedByKey);
        break;
      case 'scope':
        if (search) return;
        setConversationScope(conversationScope() === 'all' ? 'folder' : 'all');
        break;
      case 'escape':
        if (search) setSearchQuery('');
        else scrollEl.focus({ preventScroll: true });
        break;
      case 'parent':
        if (search || !climbToParent()) return;
        break;
      default:
        // Message actions: archive, delete, move, spam, read, star, undo, reply…, tags.
        if (runShortcut(e)) break;
        return;
    }
    e.preventDefault();
  }

  // Open a row by id once it's here: the folder's remembered item (per view mode,
  // Thunderbird-style) when entering it, or a message asked for by a notification or kept from a
  // search (`asked`: a message id, its conversation in conversation view; it replaces whatever
  // is selected, and its fallback runs if the folder doesn't have it).
  function openById(item: number, asked?: Reveal) {
    const force = asked != null;
    let disposed = false;
    onCleanup(() => {
      disposed = true;
      setRestorePending(false);
    });
    setRestorePending(true);
    // The empty reader stays quiet at most this long, then shows its hint as usual.
    const quietTimer = setTimeout(() => setRestorePending(false), 150);
    // index_of answers both questions at once: still in this folder, and where (any depth).
    let target = item;
    const where: Promise<number | null> = asked
      ? api.locateMessage(folderId, asked.id, threaded, sort, filterArg()).then((l) => {
          if (l) target = l.id;
          return l?.index ?? null;
        })
      : api.indexOf(folderId, item, threaded, sort, filterArg());
    void where
      .catch(() => null)
      .then(async (idx) => {
        if (disposed) return;
        if (idx == null) {
          if (!force) rememberSelection(folderId, threaded, null);
          else if (asked && filtered && (await api.locateMessage(folderId, asked.id, threaded, sort, undefined).catch(() => null))) {
            // Asked for (a notification's message) but hidden by the quick filter: the filter goes,
            // so it shows (the list remounts without it and takes the request), with a way back.
            if (disposed) return;
            setListFilter(NO_FILTER);
            revealMessage(folderId, asked.id);
            showToast({ kind: 'ok', text: t('messageList.filterOff'), action: { label: t('messageList.filterOnAgain'), run: () => setListFilter(quick) } });
          } else asked?.fallback?.();
          return;
        }
        // The user may have picked something meanwhile: never override that. (While Chats is open,
        // a conversation found is kept for Mail, `keepForMail`: the one selected is a chat.)
        const forMail = threaded && untrack(mainView) === 'chats';
        const taken = () => (forMail ? keptForMail() != null : untrack(selectedId) != null);
        if (!force && taken()) return;
        // Scroll only if the row isn't on screen, then centred. (Before the first page lands the
        // list may not be that long yet, so this is repeated once the row is here.)
        const reveal = (i: number) => {
          if (rowHidden(i)) scrollToRow(i, { align: 'center' });
        };
        setSelIndex(idx);
        if (idx < count()) reveal(idx);
        // Open it as soon as its row (one page, fetched directly) is here.
        let m = await model.rowAt(idx);
        let k = idx;
        if (disposed || (!force && taken())) return;
        if (m?.id !== target) {
          // List shifted between index_of and the page fetch: find it nearby.
          k = model.indexOfId(target);
          m = k >= 0 ? model.row(k) : undefined;
        }
        // Asked for as it came in (a draft just scheduled): the rows are still the ones before it.
        for (let i = 0; !m && force && i < 20; i++) {
          await new Promise((r) => setTimeout(r, 50));
          if (disposed) return;
          k = model.indexOfId(target);
          m = k >= 0 ? model.row(k) : undefined;
        }
        if (!m) return;
        setSelIndex(k);
        // A conversation: its reader opens the message asked for, not the newest.
        if (asked && threaded) focusInConversation(m.id, asked.id);
        if (forMail) keepForMail(m as ThreadSummary);
        else select(m);
        queueMicrotask(() => reveal(k));
      })
      .finally(() => {
        clearTimeout(quietTimer);
        if (!disposed) setRestorePending(false);
      });
  }

  if (!search) {
    const revealed = takeReveal(folderId);
    const remembered = rememberedSelection(folderId, threaded);
    const kept = untrack(selectedId);
    if (revealed) openById(revealed.id, revealed);
    // Sorted another way with a message open: find it in the new order.
    else if (kept != null && !threaded) openById(kept, { folderId, id: kept });
    else if (remembered != null && kept == null) openById(remembered);
    // Asked for while this folder is already showing.
    createEffect(
      on(
        revealRequest,
        () => {
          const r = takeReveal(folderId);
          if (r) openById(r.id, r);
        },
        { defer: true },
      ),
    );
  }

  // Lets message actions open the next older row (own actions) and re-sync after undo.
  onCleanup(
    registerListNav(search ? 'search' : 'folder', {
      advance() {
        const cur = selIndex();
        const it = model.row(cur);
        if (!it) return null;
        // One update: the row goes, the rows below move up, and the next older one (now in the
        // same place) opens. The last row falls back to the newer one above.
        batch(() => {
          if (model.remove(new Set([it.id])) > 0) setGroups(removeRows(groups(), [cur]));
          const n = count();
          if (n > 0) selectIndex(Math.min(cur, n - 1));
          else threaded ? selectThread(null) : selectMessage(null);
        });
        return { id: it.id, index: cur, row: it };
      },
      step() {
        const cur = selIndex();
        const n = count();
        if (n > 1) selectIndex(cur + 1 < n ? cur + 1 : cur - 1);
      },
      putBack(r) {
        // The undone row returns to its place, selected, in one update.
        batch(() => {
          if (model.insert(r.row as Item, r.index)) {
            setGroups(insertRow(groups(), r.index, groupLabel(r.row as Item)));
            setSelIndex(r.index);
          }
          select(r.row as Item);
        });
      },
      refresh() {
        // Results acted on may have left the search (deleted, in a search of one folder): the
        // open one too, then (its place taken before the rows are fetched again).
        const sp = untrack(applied);
        const id = untrack(selectedId);
        const was = id != null ? model.indexOfId(id) : -1;
        model.invalidate();
        if (search && sp && id != null) keepIfFound(sp, id, true, was);
      },
      rowsAfter(id, n) {
        const at = model.indexOfId(id);
        const out: number[] = [];
        for (let i = at + 1; at >= 0 && out.length < n; i++) {
          const r = model.row(i);
          if (!r) break;
          out.push(r.id);
        }
        return out;
      },
      removeMany(items, keepOpen = false) {
        const gone = new Set(items);
        const at: number[] = [];
        for (const id of items) {
          const k = model.indexOfId(id);
          if (k >= 0) at.push(k);
        }
        const first = at.length ? Math.min(...at) : -1;
        batch(() => {
          if (model.remove(gone) > 0) setGroups(removeRows(groups(), at));
          const n = count();
          anchorIdx = -1;
          if (keepOpen) {
            const open = untrack(selectedId);
            setSelIndex(open != null ? model.indexOfId(open) : -1);
          } else if (n > 0 && first >= 0) selectIndex(Math.min(first, n - 1));
          else threaded ? selectThread(null) : selectMessage(null);
        });
      },
      hold() {
        return model.hold();
      },
      pickAll() {
        void pickAll();
      },
      sync() {
        const id = untrack(selectedId);
        if (id == null) return;
        const k = model.indexOfId(id);
        if (k >= 0) {
          setSelIndex(k);
          scrollToRow(k, { align: 'auto' });
        }
      },
    }),
  );

  // ---- swiping a row sideways (two fingers on a trackpad, one on a Magic Mouse: wheel events
  // with a horizontal delta, see lib/swipe.ts): the row follows over a bar that fills in with
  // an icon, and what it does is decided when they let go: it acts if it has been taken far
  // enough, or its speed would have taken it that far (as in Mail and Outlook). What each way does is Settings › Keyboard and trackpad.

  /** The row being swiped (the one the gesture began on: its element, and the message or
   *  conversation it showed then), the gesture, the row's width, and whether its action is
   *  under way (the row is on its way off). */
  let swiping: { el: HTMLElement; id: number; g: Swipe; width: number; busy?: boolean } | null = null;
  let swipeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The bar behind the swiped row: which row, which way, and what it says. */
  const [swipeBar, setSwipeBar] = createSignal<{ id: number; side: 'left' | 'right'; kind: SwipeAction; icon: SwipeIcon; label: string } | null>(null);
  /** What's to be drawn on the row next frame (writes are made once a frame, not per event). */
  let swipeDraw: { el: HTMLElement; x: number; w: number; p: number } | null = null;
  let swipeFrame = 0;
  const drawSwipe = () => {
    swipeFrame = 0;
    const d = swipeDraw;
    swipeDraw = null;
    if (!d) return;
    d.el.style.setProperty('--swipe-x', `${d.x}px`);
    d.el.style.setProperty('--swipe-w', `${d.w}px`);
    d.el.style.setProperty('--swipe-p', String(d.p));
  };
  const actionFor = (side: 'left' | 'right'): SwipeAction => (side === 'left' ? swipeLeft() : swipeRight());
  /** The bar's words and icon for `action` on this row. */
  function swipeSays(action: SwipeAction, it: Item): { icon: SwipeIcon; label: string } {
    const forever = (props.folder.role === 'trash' || props.folder.role === 'junk') && !search;
    switch (action) {
      case 'trash':
        return forever ? { icon: 'forever', label: t('actions.deleteForever') } : { icon: 'trash', label: t('actions.delete') };
      case 'archive':
        return { icon: 'archive', label: t('actions.archive') };
      case 'read':
        return it.unread ? { icon: 'read', label: t('actions.markRead') } : { icon: 'unread', label: t('actions.markUnread') };
      case 'star':
        return it.flagged ? { icon: 'unstar', label: t('actions.unstar') } : { icon: 'star', label: t('actions.star') };
      default:
        return { icon: 'trash', label: '' };
    }
  }
  /** The row put back in its place (it slides there), its bar taken away when it has. */
  function swipeRelease(w: NonNullable<typeof swiping>) {
    swipeDraw = null;
    w.el.dataset.release = '';
    w.el.style.setProperty('--swipe-x', '0px');
    w.el.style.setProperty('--swipe-w', '0px');
    setTimeout(() => {
      if (swiping?.el === w.el && !swiping.g.done) return; // swiped again meanwhile
      for (const k of ['swipe', 'swipeLabel', 'swipeKind', 'swipeArmed', 'release', 'leaving']) delete w.el.dataset[k];
      for (const k of ['--swipe-x', '--swipe-w', '--swipe-p']) w.el.style.removeProperty(k);
      if (!swiping || swiping.el === w.el) setSwipeBar(null);
    }, 450); // (after its spring back)
  }
  /** The swipe's marks taken off at once, without the row sliding back (for a row that has gone). */
  function swipeClear(w: NonNullable<typeof swiping>) {
    swipeDraw = null;
    for (const k of ['swipe', 'swipeLabel', 'swipeKind', 'swipeArmed', 'release', 'leaving']) delete w.el.dataset[k];
    for (const k of ['--swipe-x', '--swipe-w', '--swipe-p']) w.el.style.removeProperty(k);
    if (!swiping || swiping.el === w.el) setSwipeBar(null);
  }
  /** Acts on the row with message or conversation `id` (it may have moved by now). */
  async function swipeAct(id: number, action: SwipeAction) {
    const i = model.indexOfId(id);
    const it = i >= 0 ? model.row(i) : undefined;
    if (!it || action === 'none') return;
    // A search result is in its own folder, and always one message.
    const fid = search ? (it as MessageSummary).folderId : folderId;
    const role = folderById(fid)?.role;
    if (action === 'star') {
      const mid = threaded ? (it as ThreadSummary).latestMessageId : it.id;
      return runAction({ kind: it.flagged ? 'unflag' : 'flag' }, { ids: [mid], folderId: fid, advance: false });
    }
    const info = await api.selectionInfo(fid, [it.id], threaded);
    if (info.ids.length === 0) return;
    const base = { ids: info.ids, folderId: fid };
    if (action === 'read') return runAction({ kind: info.anyUnread ? 'read' : 'unread' }, { ...base, advance: false });
    const forever = action === 'trash' && (role === 'trash' || role === 'junk');
    if (forever && !(await confirmDialog(t('actions.deleteForeverConfirm', { count: info.ids.length }), t('actions.deleteForever')))) return;
    const kind = action === 'archive' ? 'archive' : forever ? 'deleteForever' : 'trash';
    // The open row goes as when its own button is pressed (the next one opens); any other
    // leaves the open one alone.
    const open = untrack(selectedId) === it.id && !multiPicked();
    return runAction({ kind }, open ? { ...base, advance: true } : { ...base, advance: false, items: [it.id], keepOpen: true });
  }
  /** The swipe has gone far enough: what it does. A row that goes (delete, archive) first slides
   *  the rest of the way off, then the action is made; the others slide back as they act. */
  function swipeCommit(w: NonNullable<typeof swiping>, side: 'left' | 'right', action: SwipeAction, id: number) {
    w.g = { ...w.g, done: true };
    w.busy = true;
    // Search results keep a message deleted or archived (`runAction`), so there it slides back
    // as for the actions that keep the row, rather than fly off and come back.
    if ((action !== 'trash' && action !== 'archive') || search) {
      swipeRelease(w);
      void swipeAct(id, action);
      return;
    }
    swipeDraw = null;
    w.el.dataset.release = '';
    w.el.dataset.leaving = '';
    w.el.style.setProperty('--swipe-x', `${side === 'left' ? -w.width : w.width}px`);
    w.el.style.setProperty('--swipe-w', `${w.width}px`);
    w.el.style.setProperty('--swipe-p', '1');
    setTimeout(() => {
      // The gap closes first: the rows below slide up over it, and only then is the message
      // removed (the list is already as it will be, so nothing jumps).
      void closeGap(w.el).then((held) => {
        // The list is drawn by position, so once the row has left, its elements show other
        // messages: the held rows and the swipe's marks are let go in that very step (before
        // anything is painted), not when the core has answered, or the list would show a row
        // out of place meanwhile.
        let gone = false;
        const letGo = () => {
          // Only once the row has gone: its element shows another message, or none. A sender's
          // picture loading or a page of rows arriving changes the list too, and letting go
          // then would drop the rows below back down and up again.
          if (w.el.isConnected && w.el.dataset.id === String(id) && model.indexOfId(id) >= 0) return;
          seen.disconnect();
          held.forEach((a) => a.cancel());
          swipeClear(w);
          gone = true;
          swipeFollow();
        };
        const seen = new MutationObserver(letGo);
        seen.observe(scrollEl, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-id'] });
        return swipeAct(id, action).finally(() => {
          seen.disconnect();
          held.forEach((a) => a.cancel());
          // (One that was refused is still there: it slides back.)
          if (model.indexOfId(id) >= 0) swipeRelease(w);
          // (Its marks went as it left: its element may be in another swipe by now.)
          else if (!gone) swipeClear(w);
        });
      });
    }, 160);
  }
  /** The rows below `gone` (which has slid off) slide up by its height, and its bar closes to nothing, and they stay so until
   *  the returned animations are canceled. The list places a row by `translateY`. Resolves
   *  when they have arrived. The groups' headers below go along; the last message of a group
   *  takes its header with it, so they close over that too. */
  function closeGap(gone: HTMLElement): Promise<Animation[]> {
    const place = (el: HTMLElement) => Number(/translateY\(([-\d.]+)px\)/.exec(el.style.transform)?.[1] ?? NaN);
    const top = place(gone);
    const h = gone.getBoundingClientRect().height;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || Number.isNaN(top) || !h) return Promise.resolve([]);
    const held: Animation[] = [];
    const i = model.indexOfId(Number(gone.dataset.id));
    const by = h + (startsGroup(groups(), i)?.count === 1 ? GROUP_HEAD : 0);
    for (const el of scrollEl.querySelectorAll<HTMLElement>('.row[data-id], .group-box')) {
      const row = el.classList.contains('row');
      const y = row ? place(el) : parseFloat(el.style.top);
      if (el === gone || !(y > top)) continue;
      const from = row ? y : 0;
      held.push(el.animate([{ transform: `translateY(${from}px)` }, { transform: `translateY(${from - by}px)` }], { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' }));
    }
    // The red bar the row left over closes with the gap: its height shrinks away as the rows rise.
    const bar = gone.querySelector<HTMLElement>('.swipe-bar');
    if (bar) held.push(bar.animate([{ bottom: '1px' }, { bottom: `${h}px` }], { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' }));
    return Promise.all(held.map((a) => a.finished.catch(() => {}))).then(() => held);
  }
  /** With the system's word for the fingers lifting (the app says it has it: `scroll_lift.rs`,
   *  or one has come: the tests send one), a swipe acts when they lift. Without, it acts when
   *  the bar is full. */
  let liftSeen = false;
  let liftNative = false;
  let onX11 = false;
  const lifting = () => liftSeen || liftNative;
  /** The message or conversation the swipe began on, if its row still shows it: mail arriving
   *  above (while a swipe is held, up to 4 s on a Mac) moves the rows, and the swipe is then
   *  dropped rather than acting on whatever is in that place now. */
  function swipedItem(w: NonNullable<typeof swiping>): Item | undefined {
    if (w.el.dataset.id !== String(w.id)) return undefined;
    const i = model.indexOfId(w.id);
    return i >= 0 ? model.row(i) : undefined;
  }
  /** The row swiped away before this one has just left. The list is drawn by position, so the
   *  message this swipe is on is in another element now, where it was on screen: the swipe goes
   *  on there. (Only then: rows moved by mail coming or going elsewhere drop it.) */
  function swipeFollow() {
    const w = swiping;
    if (!w || w.busy || w.g.done || w.el.dataset.id === String(w.id)) return;
    const el = scrollEl.querySelector<HTMLElement>(`.row[data-id="${w.id}"]`);
    if (!el) return;
    swipeClear(w);
    w.el = el;
  }
  /** They let go: what the swipe does, or the row slides back. */
  function swipeDecide(w: NonNullable<typeof swiping>) {
    const side = swipeSide(w.g);
    const action = side ? actionFor(side) : 'none';
    const it = swipedItem(w);
    if (w.g.done || !side || action === 'none' || !it || !swipeActsOnLift(w.g, w.width)) {
      w.g = { ...w.g, done: true };
      if (!w.busy) swipeRelease(w);
      return;
    }
    swipeCommit(w, side, action, it.id);
  }
  function onLift() {
    const w = swiping;
    if (!w || w.g.done || w.busy) return;
    // Lifted before it was clear which way it went (a quick flick): what comes now is only its
    // momentum, which mustn't take the row along, as no lift would come to let it go.
    if (!w.g.axis) w.g = { ...w.g, done: true };
    if (w.g.axis !== 'x') return;
    // Decided from where it was when they lifted: what comes after is the momentum, which would
    // count the flick twice (in how far, and in how fast), so a swipe stopped short could act.
    swipeDecide(w);
  }
  /** The row under the pointer, if any, and what it shows: where a gesture begins. */
  function swipeRowAt(e: WheelEvent): { el: HTMLElement; id: number } | null {
    const el = e.target instanceof Element ? (e.target.closest('.row') as HTMLElement | null) : null;
    const id = el?.dataset.id ? Number(el.dataset.id) : NaN;
    return el && Number.isFinite(id) ? { el, id } : null;
  }
  function onWheel(e: WheelEvent) {
    if (!swipeOn() || e.ctrlKey || e.defaultPrevented || mainView() !== 'mail' || !!search !== searchActive()) return;
    // A mouse's wheel isn't a swipe: Shift+wheel and a tilt wheel scroll sideways too, and a
    // wheel that goes by lines or pages (`deltaMode` 1 or 2) is a mouse's; touchpads send pixels.
    if (e.shiftKey || e.deltaMode !== 0) return;
    if (document.querySelector('.modal-backdrop')) return;
    // A gesture begins on the row under the pointer, and stays on it; one that begins over no
    // row (a group's header, the empty list) isn't a swipe.
    if (!swiping) {
      const at = swipeRowAt(e);
      if (!at) return;
      swiping = { ...at, g: newSwipe(), width: at.el.clientWidth };
    }
    let w = swiping;
    // (`liftNative` on Linux: the app, so WebKitGTK, not a browser.)
    const [wx, dy] = wheelPixels(e, scrollEl.clientHeight, liftNative && platform === 'linux' ? webkitGtkPace(onX11, innerWidth, innerHeight) : undefined);
    const hold = lifting() ? SWIPE_LIFT_HOLD_MS : undefined;
    const next = swipeStep(w.g, swipeFlip() ? -wx : wx, dy, e.timeStamp, hold);
    if (next.began && w.g.at !== -Infinity) {
      // A new swipe over the old one's momentum (or after its pause): on the row now under the
      // pointer (the old one may have gone, and the rows moved up). One left short slides back.
      if (!w.g.done && !w.busy) swipeRelease(w);
      const at = swipeRowAt(e);
      if (!at) {
        swiping = null;
        clearTimeout(swipeTimer);
        return;
      }
      w = swiping = { ...at, g: next, width: at.el.clientWidth };
    } else w.g = next;
    clearTimeout(swipeTimer);
    const mine = w;
    swipeTimer = setTimeout(() => {
      swiping = null;
      if (mine.busy) return; // on its way off: its own end puts it right
      swipeRelease(mine); // (left alone short of full: back it goes; for one that has acted, its end)
    }, swipeWait(w.g, hold));
    // Up and down is the list scrolling, as ever.
    if (w.g.axis !== 'x') return;
    e.preventDefault();
    if (w.g.done) return;
    const side = swipeSide(w.g);
    const action = side ? actionFor(side) : 'none';
    const it = swipedItem(w);
    if (!it) {
      // Its row shows another message now: the swipe is over, the row back in its place.
      w.g = { ...w.g, done: true };
      swipeRelease(w);
      return;
    }
    if (!side || action === 'none') {
      // Nothing to do that way: taken there from the other side, the row is back in its place.
      if (w.el.dataset.swipe) {
        delete w.el.dataset.swipeArmed;
        swipeDraw = { el: w.el, x: 0, w: 0, p: 0 };
        if (!swipeFrame) swipeFrame = requestAnimationFrame(drawSwipe);
      }
      return;
    }
    if (w.el.dataset.swipe !== side || w.el.dataset.swipeKind !== action) {
      const says = swipeSays(action, it);
      w.el.dataset.swipe = side;
      w.el.dataset.swipeKind = action;
      w.el.dataset.swipeLabel = says.label;
      setSwipeBar({ id: it.id, side, kind: action, icon: says.icon, label: says.label });
    }
    delete w.el.dataset.release;
    const lift = lifting();
    const x = swipeOffset(w.g, w.width, undefined, lift);
    swipeDraw = { el: w.el, x, w: Math.abs(x), p: swipeProgress(w.g, w.width) };
    if (!swipeFrame) swipeFrame = requestAnimationFrame(drawSwipe);
    if (lift) {
      // Lifting now would act (the icon grows to say so); it's decided when they lift.
      if (swipeActsOnLift(w.g, w.width)) w.el.dataset.swipeArmed = '';
      else delete w.el.dataset.swipeArmed;
    } else if (swipePast(w.g, w.width)) {
      // The bar is full: it acts, as the bar showed it would.
      swipeCommit(w, side, action, it.id);
    }
  }
  onCleanup(() => {
    clearTimeout(swipeTimer);
    cancelAnimationFrame(swipeFrame);
  });

  // Only while swiping is on: with a listener that may stop the wheel, the browser waits for it
  // before each scroll of the list.
  createEffect(() => {
    if (!swipeOn()) return;
    scrollEl.addEventListener('wheel', onWheel, { passive: false });
    onCleanup(() => scrollEl.removeEventListener('wheel', onWheel));
  });

  onMount(() => {
    void api.scrollLiftAvailable().then((yes) => (liftNative = yes));
    void api.runsOnX11().then((yes) => (onX11 = yes));
    const unLift = events.onScrollLift(() => {
      liftSeen = true;
      onLift();
    });
    onCleanup(() => void unLift.then((f) => f()));
    window.addEventListener('keydown', onKey);
    // Results mount while the user types; don't steal focus from the search field.
    // (Not away from the sender panel: opening a message there brings its folder up.)
    if (!search && !document.activeElement?.closest('.sender-pane')) scrollEl.focus({ preventScroll: true });
    // Arrived here with N/P from a folder with nothing left unread.
    const arrival = search ? null : takeUnreadOnArrival(folderId);
    if (arrival) void nextUnread(arrival.back);
  });
  onCleanup(() => {
    window.removeEventListener('keydown', onKey);
  });


  return (
    <section class="list" aria-label={search ? t('messageList.searchLabel') : t('messageList.label')}>
      <Show when={props.search}>
        {(sp) => (
          // As a folder's header, with the count where its name is (the query is in the search field).
          <header class="list-head search-head" data-tauri-drag-region={DRAG}>
            <div class="list-title" data-tauri-drag-region={DRAG}>
              {/* What the search looks through, right under the field (set in Search options,
                  the funnel beside it): always in sight while searching. */}
              <div
                class="list-sub search-scope"
                data-tauri-drag-region={DRAG}
                title={t('messageList.scopeTitle', { scope: scopeLabel(), fields: fieldsLabel() })}
              >
                {t('messageList.scope', { scope: scopeLabel(), fields: fieldsLabel() })}
              </div>
              <h2 class="search-count" data-tauri-drag-region={DRAG}>
                <span>
                  <Show when={model.state.total != null} fallback={t('messageList.searching')}>
                    {model.state.total === 0
                      ? noFields(applied())
                        ? t('messageList.nothingTicked')
                        : t('messageList.noResults')
                      : t('messageList.results', { count: model.state.total ?? 0 })}
                  </Show>
                </span>
                {/* What a search of every folder left out: only in Trash or Spam. (The spinner after it
                    is hidden whenever this changes: the new results are in.) */}
                <Show when={model.state.total != null && trashLeftOut() > 0}>
                  <button
                    class="search-trash"
                    title={t('messageList.trashLeftOutTitle', { count: trashLeftOut() })}
                    onClick={() => setSearchTrashOnce(true)}
                  >
                    {t('messageList.trashLeftOut', { count: trashLeftOut() })}
                  </button>
                </Show>
                {/* They're in by that link, for this search: the way back, in the same place. (In by
                    Search options, they're left out there again, where they were put in.) */}
                <Show when={model.state.total != null && applied()?.folderId == null && applied()?.trash && searchTrashOnce() && !searchTrash()}>
                  <button
                    class="search-trash"
                    title={t('messageList.excludeTrashTitle')}
                    onClick={() => setSearchTrashOnce(false)}
                  >
                    {t('messageList.excludeTrash')}
                  </button>
                </Show>
                {/* Reserved slot: visible while a newer query is pending, no layout shift. */}
                <span
                  class="spinner small search-pending"
                  classList={{
                    on: model.state.pending || model.state.total == null || searchQuery().trim() !== sp().query,
                  }}
                  aria-hidden="true"
                />
              </h2>
            </div>
            <SaveSearchButton />
            <ViewMenuButton />
          </header>
        )}
      </Show>
      <Show when={search && filterOn(applied()?.filter ?? NO_FILTER)}>
        <div class="filter-bar" role="status">
          <span class="filter-what">{t('messageList.showing', { filter: filterLabel(applied()!.filter) })}</span>
          <button class="filter-clear" title={t('messageList.showAllResults')} aria-label={t('messageList.showAllResults')} onClick={() => setSearchFilter(NO_FILTER)}>
            {t('messageList.showAll')}
          </button>
        </div>
      </Show>
      <Show when={!search}>
      <header class="list-head" data-tauri-drag-region={DRAG}>
        <div class="list-title" data-tauri-drag-region={DRAG}>
          <FolderCrumbs folder={props.folder} />
          <div class="list-sub" data-tauri-drag-region={DRAG}>
            {/* The counts are the quick filter's shortcuts: unread shows only unread (again: all),
                the others show everything. */}
            <Show when={threaded}>
              <button class="count-btn" title={t('messageList.showAllMessages')} onClick={() => setListFilter(NO_FILTER)}>
                {t('messageList.messages', { count: props.folder.syncedCount })}
              </button>
              <span class="dot-sep">·</span>
            </Show>
            <button class="count-btn" title={t('messageList.showAllMessages')} onClick={() => setListFilter(NO_FILTER)}>
              <Show when={model.state.total != null} fallback={threaded ? t('messageList.conversationsCounting') : t('messageList.messages', { count: count() })}>
                {t(threaded ? 'messageList.conversations' : 'messageList.messages', { count: model.state.total ?? 0 })}
              </Show>
            </button>
            <Show when={props.folder.unread > 0}>
              <span class="dot-sep">·</span>
              <button
                class="count-btn count-unread"
                classList={{ on: listFilter().read === false }}
                aria-pressed={listFilter().read === false}
                title={listFilter().read === false ? t('messageList.showAllMessages') : t('messageList.showUnread')}
                onClick={() => setListFilter({ ...listFilter(), read: listFilter().read === false ? null : false })}
              >
                {t('messageList.unread', { count: props.folder.unread })}
              </button>
            </Show>
          </div>
        </div>
        <ViewMenuButton />
      </header>
      <Show when={filtered}>
        <div class="filter-bar" role="status">
          <span class="filter-what">{t('messageList.showing', { filter: filterLabel(quick) })}</span>
          <button class="filter-clear" title={t('messageList.showAllMessages')} aria-label={t('messageList.showAllMessages')} onClick={() => setListFilter(NO_FILTER)}>
            {t('messageList.showAll')}
          </button>
        </div>
      </Show>
      </Show>
      <div
        class="list-scroll"
        ref={scrollEl}
        tabIndex={0}
        role="listbox"
        aria-multiselectable={true}
        aria-label={t('messageList.folderLabel', { folder: props.folder.displayName })}
        aria-activedescendant={selIndex() >= 0 ? `${rowPrefix}-${selIndex()}` : undefined}
        onFocusIn={() => setListFocused(true)}
        onFocusOut={(e) => {
          if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setListFocused(false);
        }}
      >
        <Show when={model.state.total === 0}>
          <Show
            when={search}
            fallback={
              <Show
                when={filtered}
                fallback={
                  <div class="list-empty">
                    <div class="list-empty-title">{t('messageList.empty')}</div>
                    <div class="list-empty-sub">{t('messageList.emptyFolder')}</div>
                  </div>
                }
              >
                <div class="list-empty">
                  <div class="list-empty-title">{t('messageList.nothingHere')}</div>
                  <div class="list-empty-sub">
                    {t('messageList.noneFiltered', { filter: inSentence(filterLabel(quick)) })}{' '}
                    <button class="link-btn" onClick={() => setListFilter(NO_FILTER)}>
                      {t('messageList.showAll')}
                    </button>
                  </div>
                </div>
              </Show>
            }
          >
            <Show
              when={!noFields(applied())}
              fallback={
                <div class="list-empty">
                  <div class="list-empty-title">{t('messageList.nothingToMatch')}</div>
                  <div class="list-empty-sub">{t('messageList.tickMatchIn')}</div>
                </div>
              }
            >
              <div class="list-empty">
                <div class="list-empty-title">{t('messageList.noResults')}</div>
                <div class="list-empty-sub search-hint">
                  <Show when={applied()?.fields}>
                    <div class="search-hint-fields">
                      {ALL_SEARCH_FIELDS.every((f) => applied()!.fields!.includes(f))
                        ? t('messageList.searchingAll')
                        : t('messageList.onlySearching', { fields: applied()!.fields!.map((f) => inSentence(FIELD_LABEL(f))).join(t('messageList.and')) })}
                    </div>
                  </Show>
                  <Show when={filterOn(applied()?.filter ?? NO_FILTER)}>
                    <div class="search-hint-fields">{t('messageList.showingOnly', { filter: inSentence(filterLabel(applied()!.filter)) })}</div>
                  </Show>
                  {parts('messageList.try', {
                    from: <code>{'from:'}</code>,
                    to: <code>{'to:'}</code>,
                    subject: <code>{'subject:'}</code>,
                    phrase: <code>{t('messageList.phrase')}</code>,
                    exclude: <code>{t('messageList.exclude')}</code>,
                    tag: <code>{'tag:work'}</code>,
                  })}
                </div>
              </div>
            </Show>
          </Show>
        </Show>
        <Show when={model.state.error && model.state.total == null}>
          <div class="list-empty">
            <div class="list-empty-title">{t('messageList.loadFailed')}</div>
            <div class="list-empty-sub">{model.state.error}</div>
          </div>
        </Show>
        <div class="list-canvas" style={{ height: `${virt.getTotalSize()}px` }}>
          <For each={virt.getVirtualItems()}>
            {(item) => {
              // (item.index is the list slot; mi, the row's own index.)
              const mi = () => viewToModel(item.index);
              const m = () => model.row(mi());
              const head = () => startsGroup(groups(), mi());
              const folded = () => isCollapsed(head());
              // The stand-in's name: the first row's group, once that row is in.
              const headLabel = (g: Group) => (g.standIn ? ((m() && groupLabel(m()!)) ?? '') : g.label);
              return (
                <>
                <Show when={head()}>
                  {(g) => (
                    <div class="group-box" style={{ top: `${item.start}px`, height: `${groupHeight(g())}px` }}>
                    <div
                      class="group-head"
                      classList={{ folded: folded(), 'stand-in': !!g().standIn }}
                      role="button"
                      title={g().standIn ? undefined : t('messageList.selectGroup', { count: g().count, name: g().label })}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void pickGroup(g())}
                    >
                      <button
                        class="group-fold"
                        classList={{ open: !folded() }}
                        title={t(folded() ? 'messageList.showGroup' : 'messageList.hideGroup', { name: g().label, click: t('viewMenu.altClick', { alt: platform === 'macos' ? '⌥' : 'Alt' }) })}
                        aria-label={t(folded() ? 'messageList.showGroupLabel' : 'messageList.hideGroupLabel', { name: g().label })}
                        aria-expanded={!folded()}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleGroup(g(), e.altKey);
                        }}
                      >
                        <ChevronIcon size={12} />
                      </button>
                      <span class="group-label">{headLabel(g())}</span>
                      <Show when={!g().standIn && (sortNow() !== 'received' || folded())}>
                        <span class="group-count">{fmtNum(g().count)}</span>
                      </Show>
                      {/* (Not on search results: they're in several folders; pick the group
                          by its header and delete from there.) */}
                      <Show when={!search}>
                      <button
                        class="group-del"
                        title={t('messageList.deleteGroup', { count: g().count, name: g().label })}
                        aria-label={t('messageList.deleteGroupLabel', { name: g().label })}
                        onClick={(e) => {
                          e.stopPropagation();
                          void deleteGroup(g());
                        }}
                      >
                        <TrashIcon size={12} />
                      </button>
                      </Show>
                    </div>
                    </div>
                  )}
                </Show>
                <Show when={!folded() && item.index !== headOnly()}>
                <div
                  id={`${rowPrefix}-${mi()}`}
                  role="option"
                  class="row"
                  data-id={m()?.id}
                  classList={{
                    selected: !!m() && shownSelected(m()!.id),
                    unread: !!m()?.unread,
                    // the next group's header follows: it's the divider
                    'before-group': !!startsGroup(groups(), mi() + 1),
                  }}
                  aria-selected={!!m() && shownSelected(m()!.id)}
                  style={{
                    transform: `translateY(${item.start + (head() ? GROUP_HEAD : 0)}px)`,
                    ...selectedRowVars(!!m() && shownSelected(m()!.id), listFocused(), !windowActive()),
                    ...rowRadius(mi()),
                    ...rowHead(mi()),
                  }}
                  onMouseDown={(e) => {
                    if (e.button !== 0) return;
                    if (e.shiftKey) {
                      e.preventDefault(); // no text selection
                      scrollEl.focus({ preventScroll: true });
                      void pickRange(mi(), modKey(e));
                      return;
                    }
                    if (modKey(e)) {
                      e.preventDefault();
                      scrollEl.focus({ preventScroll: true });
                      togglePick(mi());
                      return;
                    }
                    const it = m();
                    // (Picked search results can be in several folders: one dragged at a time.)
                    const dragItems = !search && it && multiPicked() && picked().has(it.id) ? [...picked()] : undefined;
                    anchorIdx = mi();
                    // One of several picked: they stay picked while it's pressed, to be dragged
                    // together; only a click (released without moving) makes it the one.
                    const choose = () => {
                      setPicked([]);
                      selectIndex(mi(), false);
                    };
                    if (!dragItems) choose();
                    if (it) {
                      // A search result moves from its own folder (and account), not the one
                      // the search started in.
                      const own = search ? folderById((it as MessageSummary).folderId) : undefined;
                      startMessageDrag(e, {
                        accountId: own?.accountId ?? props.folder.accountId,
                        sourceFolderId: own?.id ?? folderId,
                        excludeFolderId: search ? ((it as MessageSummary).folderId ?? null) : folderId,
                        threaded,
                        rowId: it.id,
                        items: dragItems,
                        onClick: dragItems ? choose : undefined,
                      });
                    }
                  }}
                  onDblClick={() => props.onOpen()}
                  onContextMenu={(e) => {
                    const it = m();
                    if (it) void openRowMenu(e, e.currentTarget, it);
                  }}
                >
                  <Show when={swipeBar()?.id === m()?.id ? swipeBar() : null}>
                    {(b) => (
                      <div class="swipe-bar" data-side={b().side} data-kind={b().kind} role="presentation">
                        <SwipeGlyph icon={b().icon} />
                        <span class="swipe-bar-label">{b().label}</span>
                      </div>
                    )}
                  </Show>
                  <Show when={m()} fallback={<SkeletonRow />}>
                    {(it) =>
                      threaded ? (
                        <ThreadRowContent
                          t={it() as ThreadSummary}
                          me={me()}
                          spam={props.folder.role === 'junk'}
                          folderTag={elsewhereName((it() as ThreadSummary).elsewhere)}
                        />
                      ) : (
                        <RowContent
                          m={it() as MessageSummary}
                          re={hlRe()}
                          subjRe={hlSubjRe()}
                          folderTag={
                            search && applied()?.folderId == null
                              ? folderById((it() as MessageSummary).folderId)?.displayName
                              : elsewhereName((it() as MessageSummary).elsewhere)
                          }
                          account={search && applied()?.accountId == null ? accountOf((it() as MessageSummary).folderId) : undefined}
                          showSize={sortNow() === 'size'}
                          spam={(folderById((it() as MessageSummary).folderId)?.role ?? props.folder.role) === 'junk'}
                        />
                      )
                    }
                  </Show>
                </div>
                </Show>
                </>
              );
            }}
          </For>
        </div>
      </div>
      {rowMenu.pickers()}
    </section>
  );
}
