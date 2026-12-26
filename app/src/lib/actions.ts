import { createSignal } from 'solid-js';
import { api, errorMessage, events, type Action, type ActionKind, type ActionResult, type MessageSummary, type ThreadSummary } from '../api';
import {
  accountName,
  accounts,
  folderById,
  noteReadChange,
  patchSelectedSummary,
  searchActive,
  selectedMessageId,
  selectedSummary,
  selectedThread,
  selectedThreadId,
  selectMessage,
  selectThread,
  picked,
  setPicked,
  threaded,
} from '../state';
import { hideToast, showToast } from '../components/Toast';
import { commandFor } from './shortcuts';
import { clock } from './format';
import { coreMessage } from './coreMessages';
import { intlLocale, t } from '../locales';

// ------------------------------------------------------------- list navigation registry

/** Implemented by the mounted MessageList instances (folder list, search results). */
export interface ListNav {
  /** Drop the selected row (an own action is removing it) and select the next older row in its
   *  place (else the newer one, else nothing), scrolling only if needed. */
  advance(): Removed | null;
  /** Select the next older row (else the newer one), keeping the selected one: a search result
   *  acted on still matches (in its new folder), so it stays in the results. */
  step(): void;
  /** Undo of `advance`: the row back in its place, selected (whatever is selected now). */
  putBack(r: Removed): void;
  /** Refetch the rows on screen (puts back a row `advance` dropped when the action didn't go). */
  refresh(): void;
  /** Re-sync the list's keyboard index to the current selection. */
  sync(): void;
  /** Drop several rows (own action on rows picked together) and select the row now where the
   *  first of them was (with `keepOpen`, the open row stays open: they weren't it). */
  removeMany(items: number[], keepOpen?: boolean): void;
  /** Taken before `advance` or `removeMany` drop rows the core hasn't stored the removal of yet:
   *  until the returned function is called (stored, or refused) a page read may still have
   *  them, so it isn't shown but read again after. */
  hold(): () => void;
  /** Pick all rows (Select All). */
  pickAll(): void;
  /** The ids of up to `n` loaded rows after row `id`, in order (none if it isn't loaded). */
  rowsAfter(id: number, n: number): number[];
}
/** The row `advance` dropped. */
export interface Removed {
  id: number;
  index: number;
  row: MessageSummary | ThreadSummary;
}
const navs: { folder?: ListNav; search?: ListNav } = {};
export function registerListNav(kind: 'folder' | 'search', nav: ListNav): () => void {
  navs[kind] = nav;
  return () => {
    if (navs[kind] === nav) delete navs[kind];
  };
}
const activeNav = () => (searchActive() ? navs.search : navs.folder);

// ------------------------------------------------------------- selection snapshots

/** Conversation reader is showing (vs. a single message). */
export const conversationMode = () => threaded() && !searchActive();

type Selection = { thread: ThreadSummary } | { msg: MessageSummary } | null;
function snapshot(): Selection {
  if (conversationMode()) {
    const t = selectedThread();
    return t ? { thread: t } : null;
  }
  const m = selectedSummary();
  return m ? { msg: m } : null;
}
const currentId = () => (conversationMode() ? selectedThreadId() : selectedMessageId());
function restore(s: Selection) {
  if (!s) return;
  if ('thread' in s) selectThread(s.thread);
  else selectMessage(s.msg);
  activeNav()?.sync();
}

// ------------------------------------------------------------- run / undo

/** How long a change can be undone after it's made: the core holds it back from the server this
 *  long (mail-core's `UNDO_WINDOW_MS`). */
export const UNDO_WINDOW_MS = 5000;

const REMOVING = new Set<ActionKind>(['archive', 'trash', 'deleteForever', 'move', 'spam', 'notSpam']);

function describe(a: Action, n: number, targetName?: string): string {
  switch (a.kind) {
    case 'archive':
      return t('actions.done.archived', { count: n });
    case 'trash':
      return t('actions.done.deleted', { count: n });
    case 'deleteForever':
      return t('actions.done.deletedForever', { count: n });
    case 'spam':
      return t('actions.done.spam', { count: n });
    case 'notSpam':
      return t('actions.done.notSpam', { count: n });
    case 'move':
      return t('actions.done.moved', { count: n, folder: targetName ?? t('actions.done.folder') });
    case 'snooze': {
      const when = new Date(a.until * 1000).toLocaleString(intlLocale, clock({ weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }));
      return t('actions.done.snoozed', { count: n, when });
    }
    case 'unsnooze':
      return t('actions.done.unsnoozed', { count: n });
    default:
      return t('actions.done.generic');
  }
}

interface UndoEntry {
  /** one per folder the action went to (several for search results from several folders) */
  opIds: number[];
  /** selection before an auto-advance, and what we advanced to */
  prev: Selection;
  next: number | null;
  /** the row the advance dropped, and from which list */
  removed: Removed | null;
  nav: ListNav | undefined;
  toastId: number;
  /** rows picked together that the action took away */
  items?: number[];
}
let lastUndo: UndoEntry | null = null;

export interface RunOpts {
  ids: number[];
  /** rows picked together (message or conversation ids): dropped from the list when this
   *  removes them, picked again on undo */
  items?: number[];
  /** with `items`: the open row and the rows picked are left as they are (an action on one
   *  row beside them, a swipe) */
  keepOpen?: boolean;
  /** folder the messages are being viewed in (apply_action's folderId) */
  folderId: number;
  /** open the next older item first when this removes what's being viewed */
  advance: boolean;
  /** several search results: the folder each is in, [folder, ids], as the action goes to each
   *  folder in turn (`folderId` then only names one of them); ids not in `ids` are left out */
  spread?: [number, number[]][];
}

/** `action` on messages viewed in `folderId`; a move to another account's folder goes there
 *  whole first (#107, `moveToAccount`). */
export function applyIn(action: Action, ids: number[], folderId: number): Promise<ActionResult> {
  if (action.kind === 'move') {
    const from = folderById(folderId)?.accountId;
    const to = folderById(action.targetFolderId)?.accountId;
    if (from != null && to != null && from !== to) return api.moveToAccount(ids, folderId, action.targetFolderId);
  }
  return api.applyAction(action, ids, folderId);
}

/** A folder moved to, as the toast names it: with its account's name when that's not
 *  `fromAccountId` (#107). */
export function moveTargetName(folderId: number, fromAccountId: number | undefined): string | undefined {
  const f = folderById(folderId);
  if (!f) return undefined;
  const a = f.accountId !== fromAccountId ? accounts()?.find((x) => x.id === f.accountId) : undefined;
  return a ? `${f.displayName} (${accountName(a)})` : f.displayName;
}

/** The action applied: in `o.folderId`, or with `o.spread` in each folder its messages are in
 *  (all at once: each can be undone only for a while after it's made). */
async function applyAll(action: Action, o: RunOpts): Promise<{ opIds: number[]; changed: boolean; undoable: boolean }> {
  if (!o.spread) {
    const r = await applyIn(action, o.ids, o.folderId);
    return { opIds: r.opId != null ? [r.opId] : [], changed: r.changed, undoable: r.undoable };
  }
  const want = new Set(o.ids);
  const groups = o.spread
    .map(([f, ids]) => [f, ids.filter((id) => want.has(id))] as const)
    // (Moving: those already in the folder stay as they are.)
    .filter(([f, ids]) => ids.length > 0 && !(action.kind === 'move' && action.targetFolderId === f));
  const rs = await Promise.all(groups.map(([f, ids]) => applyIn(action, ids, f)));
  const made = rs.filter((r) => r.opId != null);
  return { opIds: made.map((r) => r.opId!), changed: rs.some((r) => r.changed), undoable: made.length > 0 && made.every((r) => r.undoable) };
}

/** Ids with an action in flight (buttons show a spinner, repeat presses are ignored). */
const [running, setRunning] = createSignal(0);
export { running };

export async function runAction(action: Action, o: RunOpts): Promise<void> {
  if (o.ids.length === 0) return;
  const removing = REMOVING.has(action.kind);
  let prev: Selection = null;
  let next: number | null = null;
  let removed: Removed | null = null;
  const nav = activeNav();
  const many = removing && !!o.items?.length;
  // Search results acted on still match (in their new folder): they stay, shown anew after.
  const inSearch = searchActive();
  // The list holds back pages read before the core has the change.
  const settle = removing && (many ? !inSearch : o.advance && !inSearch) ? (nav?.hold() ?? (() => {})) : () => {};
  // The rows picked before (with `keepOpen` they stay picked, but for those this takes away),
  // picked again if it fails or changes nothing.
  const pickedBefore = [...picked()];
  if (many) {
    if (!inSearch) nav?.removeMany(o.items!, o.keepOpen);
    setPicked(o.keepOpen ? pickedBefore.filter((id) => !o.items!.includes(id)) : []);
  } else if (removing && o.advance) {
    // Own action: open the next older item right away (the "left this folder → blank pane"
    // rule is for changes made elsewhere).
    prev = snapshot();
    if (searchActive()) nav?.step();
    else removed = nav?.advance() ?? null;
    next = currentId();
  }
  const putBack = () => {
    if (many) {
      nav?.refresh();
      setPicked(o.keepOpen ? pickedBefore : o.items!);
      return;
    }
    if (!prev) return;
    nav?.refresh();
    if (currentId() === next) restore(prev);
  };
  if (action.kind === 'read' || action.kind === 'unread') noteReadChange();
  setRunning((n) => n + 1);
  try {
    const res = await applyAll(action, o);
    settle();
    if (many && inSearch) nav?.refresh();
    if (action.kind === 'read' || action.kind === 'unread') {
      for (const id of o.ids) patchSelectedSummary(id, { unread: action.kind === 'unread' });
    } else if (action.kind === 'flag' || action.kind === 'unflag') {
      for (const id of o.ids) patchSelectedSummary(id, { flagged: action.kind === 'flag' });
    } else if (action.kind === 'snooze' || action.kind === 'unsnooze') {
      for (const id of o.ids) patchSelectedSummary(id, { snoozedUntil: action.kind === 'snooze' ? action.until : null });
    } else if (action.kind === 'tag') {
      const s = selectedSummary();
      if (s && o.ids.includes(s.id)) {
        const k = action.keyword;
        patchSelectedSummary(s.id, { tags: action.on ? (s.tags.includes(k) ? s.tags : [...s.tags, k]) : s.tags.filter((x) => x !== k) });
      }
    }
    if (!removing) return;
    if (!res.changed) {
      // Nothing changed (e.g. Archive inside All Mail): stay on what was open.
      putBack();
      return;
    }
    if (res.undoable) {
      const target = action.kind === 'move' ? moveTargetName(action.targetFolderId, folderById(o.folderId)?.accountId) : undefined;
      const entry: UndoEntry = { opIds: res.opIds, prev, next, removed, nav, toastId: 0, items: many ? o.items : undefined };
      entry.toastId = showToast({
        kind: 'ok',
        text: describe(action, o.ids.length, target),
        action: { label: t('common.undo'), run: () => void undo(entry) },
        ms: UNDO_WINDOW_MS,
      });
      lastUndo = entry;
    }
  } catch (e) {
    settle();
    putBack();
    showToast({ kind: 'error', text: errorMessage(e) });
  } finally {
    settle();
    setRunning((n) => n - 1);
  }
}

/** Copy to a folder of another account (#107): nothing changes here (the rows stay where they
 *  are), and the toast offers Undo while it waits. With `o.spread`, from each folder its
 *  messages are in. */
export async function runCopy(targetFolderId: number, o: Pick<RunOpts, 'ids' | 'folderId' | 'spread'>): Promise<void> {
  if (o.ids.length === 0) return;
  const want = new Set(o.ids);
  const groups: [number, number[]][] = o.spread ? o.spread.map(([f, ids]) => [f, ids.filter((id) => want.has(id))]) : [[o.folderId, o.ids]];
  setRunning((n) => n + 1);
  try {
    const rs = await Promise.all(groups.filter(([, ids]) => ids.length).map(([f, ids]) => api.copyToAccount(ids, f, targetFolderId)));
    const opIds = rs.flatMap((r) => (r.opId != null ? [r.opId] : []));
    if (!opIds.length) return;
    const entry: UndoEntry = { opIds, prev: null, next: null, removed: null, nav: undefined, toastId: 0 };
    const folder = moveTargetName(targetFolderId, folderById(o.folderId)?.accountId) ?? t('actions.done.folder');
    entry.toastId = showToast({
      kind: 'ok',
      text: t('actions.done.copied', { count: o.ids.length, folder }),
      action: { label: t('common.undo'), run: () => void undo(entry) },
      ms: UNDO_WINDOW_MS,
    });
    lastUndo = entry;
  } catch (e) {
    showToast({ kind: 'error', text: errorMessage(e) });
  } finally {
    setRunning((n) => n - 1);
  }
}

async function undo(entry: UndoEntry) {
  if (lastUndo === entry) lastUndo = null;
  hideToast(entry.toastId);
  try {
    await Promise.all(entry.opIds.map((id) => api.undoAction(id)));
  } catch (e) {
    entry.nav?.refresh();
    showToast({ kind: 'error', text: errorMessage(e) });
    return;
  }
  // Then the message back in its place and selected again, even if the user has moved on since;
  // not if they've left that list (another folder, a search). Only once the core has it back:
  // a conversation opened earlier would find nothing in this folder and close again.
  if (entry.items && entry.nav && entry.nav === activeNav()) {
    entry.nav.refresh();
    if (entry.items.length > 1) setPicked(entry.items);
  } else if (entry.removed && entry.nav && entry.nav === activeNav()) entry.nav.putBack(entry.removed);
  else if (entry.prev != null && currentId() === entry.next) restore(entry.prev);
}

/** Select All (⌘/Ctrl+A, Edit › Select All) outside a text field: every row of the list, or
 *  of the sender panel when it has the keyboard. */
let senderSelectAll: (() => void) | null = null;
export function registerSenderSelectAll(fn: (() => void) | null): void {
  senderSelectAll = fn;
}
export function selectAllRows(): void {
  if (senderSelectAll && document.activeElement?.closest('.sender-pane')) senderSelectAll();
  else activeNav()?.pickAll();
}

/** `z`: undo the most recent undoable action. */
export function undoLast(): boolean {
  if (!lastUndo) return false;
  void undo(lastUndo);
  return true;
}

/** What `advancePastRemoved` did: `putBack` puts the selection back (on undo); `settled` is
 *  called once the core has the change, or refused it (see `ListNav.hold`). */
export interface Advanced {
  putBack: () => void;
  settled: () => void;
}

/** A removal made outside the list (the sender pane) that takes the item open in the overview:
 *  select the next row in its place right away, as an own action does. Null when the open item
 *  stays where it is. */
export async function advancePastRemoved(chosen: MessageSummary[]): Promise<Advanced | null> {
  const nav = activeNav();
  if (!nav) return null;
  const ids = new Set(chosen.map((m) => m.id));
  const back = (prev: Selection, next: number | null) => () => {
    nav.refresh();
    if (currentId() === next) restore(prev);
  };
  if (conversationMode()) {
    const t = selectedThread();
    if (!t) return null;
    // A conversation's row goes only when its last message in this folder goes.
    const goesEntirely = async (id: number) => {
      const v = await api.getThread(id, t.folderId, 'folder', false);
      const here = v.messages.filter((m) => m.folderId === t.folderId);
      return here.length > 0 && here.every((m) => ids.has(m.id));
    };
    if (!(await goesEntirely(t.id))) return null;
    // The row landed on has to be one that stays: the rows after the open one are checked in
    // order, up to the first that stays (usually the next, so a call or two, however many
    // messages are deleted). Rows further on that go leave with the list's refresh.
    const gone = [t.id];
    for (const id of nav.rowsAfter(t.id, 50)) {
      if (!(await goesEntirely(id))) break;
      gone.push(id);
    }
    const prev = snapshot();
    const settled = nav.hold();
    nav.removeMany(gone);
    return { putBack: back(prev, currentId()), settled };
  }
  const open = selectedMessageId();
  if (open == null || !ids.has(open)) return null;
  const prev = snapshot();
  // Search results span folders: a trashed message still matches, so keep it and step on.
  const settled = searchActive() ? () => {} : nav.hold();
  if (searchActive()) nav.step();
  else if (chosen.length === 1) nav.advance();
  else nav.removeMany([...ids]);
  return { putBack: back(prev, currentId()), settled };
}

// ------------------------------------------------------------- reader header shortcuts

/** `tag-N`: toggle the Nth tag (1–9) · `tag-clear`: remove all · `tag-menu`: open the Tag menu */
export type BarCommand =
  | 'archive'
  | 'delete'
  | 'move'
  | 'copy'
  | 'spam'
  | 'unread'
  | 'star'
  | 'reply'
  | 'replyAll'
  | 'forward'
  | 'forwardAttachment'
  | 'tag-menu'
  | 'tag-clear'
  | 'snooze'
  | `tag-${number}`;
let headerHandler: ((c: BarCommand) => void) | null = null;
/** The reader header's action bar registers itself; shortcuts drive it. */
export function setHeaderHandler(fn: ((c: BarCommand) => void) | null): void {
  headerHandler = fn;
}
export function clearHeaderHandler(fn: (c: BarCommand) => void): void {
  if (headerHandler === fn) headerHandler = null;
}

/** Keymap command → reader bar command. */
const BAR_COMMANDS: Record<string, BarCommand> = {
  archive: 'archive',
  delete: 'delete',
  move: 'move',
  spam: 'spam',
  unread: 'unread',
  star: 'star',
  reply: 'reply',
  'reply-all': 'replyAll',
  forward: 'forward',
  'forward-attachment': 'forwardAttachment',
  'tag-menu': 'tag-menu',
  snooze: 'snooze',
};

/** Archive, delete, move, spam, read/unread, star, undo and the tag digits (keys from the
 *  keymap) — returns true when handled. */
export function runShortcut(e: KeyboardEvent): boolean {
  // Thunderbird: 1–9 toggle the tag in that position, 0 removes all tags (fixed keys).
  if (!e.metaKey && !e.ctrlKey && !e.altKey && /^[0-9]$/.test(e.key)) {
    headerHandler?.(e.key === '0' ? 'tag-clear' : (`tag-${Number(e.key)}` as BarCommand));
    return true;
  }
  const cmd = commandFor(e);
  if (cmd === 'undo') return undoLast() || true;
  const bar = cmd ? BAR_COMMANDS[cmd] : undefined;
  if (!bar) return false;
  headerHandler?.(bar);
  return true;
}

// ------------------------------------------------------------- server rejections

void events.onActionFailed((p) => showToast({ kind: 'error', text: coreMessage(p) }));
