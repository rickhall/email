import { batch, createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, untrack } from 'solid-js';
import { favKey, favoriteIndex, favorites, moveFavorite, openSavedSearch, openSavedSearchId, pinFavorites, savedSearchCount, savedSearchWhere, searchKey, searchKindOf, tagOf, type SavedSearch } from '../lib/favorites';
import { accountMenu, folderMenu, savedSearchMenu } from './ContextMenu';
import { hint } from '../lib/shortcuts';
import { createStore } from 'solid-js/store';
import { api, errorMessage, type Account, type Folder, type FolderRole, type GoogleLink, type SyncStatus } from '../api';
import { checkNow, checking, contactsStatus, folderById, foldersByAccount, moveAccount, selectedFolderId, selectFolder, syncByAccount, accounts, mainView, setMainView, accountName, accountTitle, mutedAccount, quietCount, chatsAccount, setChatsAccount } from '../state';
import { accountsWithChats, chats, chatsToChoose, unreadChats } from '../lib/chats';
import { ChatList } from './ChatList';
import { AccountDot } from './FolderSwitcher';
import { cancelExport, exportLabel, exportNow } from '../lib/exports';
import { fmtNum, loadPref, savePref } from '../lib/format';
import { AlertIcon, BellOffIcon, ChatIcon, ChatsIcon, CheckIcon, ChevronIcon, FolderIcon, LockIcon, MailIcon, PeopleIcon, RefreshIcon, RoleIcon, SettingsIcon, SidebarIcon, TagIcon } from './Icons';
import { tagInfo } from '../lib/tags';
import { SavedSearchIcon } from './SaveSearch';
import { ContactSources } from './ContactSources';
import { ContactList } from './ContactsView';
import { contactLinks, sourcesToChoose } from '../lib/contactSources';
import { openAccountServices, openSettings } from './Settings';
import { PasswordDialog } from './PasswordPrompt';
import { SettingsSyncRow } from './SettingsSync';
import { restartToUpdate, updateStatus } from '../lib/updates';
import { showToast } from './Toast';
import { setFlyout, toggleSidebar } from '../lib/layout';
import { DRAG, platform } from '../lib/platform';
import { msgDrag } from '../lib/messageDrag';
import { folderLayout, isInboxPath, ROLE_ORDER, roleFolders, type TreeNode } from '../lib/folderLayout';
import { t } from '../locales';

export { isInboxPath, ROLE_ORDER, roleFolders };
import { unreadBeyond, unreadMark } from './UnreadBeyond';

/** An account's Inbox (by role, or by name where the server gives none). */
const isInbox = (f: Folder) => f.role === 'inbox' || isInboxPath(f);

/** The end of a favorite's and an account's tooltip. */
const dragToReorder = () => t('sidebar.dragToReorder', { keys: `${platform === 'macos' ? '⌥' : 'Alt'}+↑/↓` });

/** Roles whose unread count isn't interesting. Drafts show their total instead. */
const NO_BADGE = new Set<FolderRole>(['sent', 'trash', 'junk', 'all', 'archive', 'important']);


/** Every selectable folder in the rail's order: accounts as arranged, each one's special folders,
 *  then its tree depth first (collapsed or not). */
export function railOrder(): Folder[] {
  const out: Folder[] = [];
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (n.folder?.selectable) out.push(n.folder);
      walk(n.children);
    }
  };
  for (const a of accounts() ?? []) {
    const layout = folderLayout(a.id, foldersByAccount[a.id] ?? []);
    walk(layout.roles);
    walk(layout.tree);
  }
  return out;
}

// Persisted expand/collapse state.
const [ui, setUi] = createStore<{ collapsedAccounts: Record<number, boolean>; expanded: Record<string, boolean> }>({
  collapsedAccounts: loadPref('ui.collapsedAccounts', {}),
  expanded: loadPref('ui.expanded', {}),
});

/** An account folded to its header (sidebar) or marker (rail): one setting for both, remembered. */
export function toggleAccount(id: number) {
  setUi('collapsedAccounts', id, (v) => !v);
  savePref('ui.collapsedAccounts', ui.collapsedAccounts);
}
export const isAccountCollapsed = (id: number) => !!ui.collapsedAccounts[id];
function isExpanded(n: TreeNode) {
  return ui.expanded[n.key] ?? n.depth === 0;
}
/** Unfold the account and the folders above `f`, so it shows (a folder just made). */
export function revealFolder(f: Folder) {
  if (ui.collapsedAccounts[f.accountId]) toggleAccount(f.accountId);
  for (let i = 1; i < f.path.length; i++) setUi('expanded', `${f.accountId}/${f.path.slice(0, i).join('\u0001')}`, true);
  savePref('ui.expanded', ui.expanded);
}
function toggleNode(n: TreeNode) {
  setUi('expanded', n.key, !isExpanded(n));
  savePref('ui.expanded', ui.expanded);
}

export function badgeFor(f: Folder): number {
  if (f.role === 'drafts') return f.total;
  if (NO_BADGE.has(f.role)) return 0;
  return f.unread;
}

// 'offline': the connection broke (no network, after sleep); it reconnects on its own, so it
// reads as work in progress, not a problem.
const ACTIVE_PHASES = new Set(['connecting', 'folders', 'headers', 'bodies', 'offline']);

function syncLabel(s: SyncStatus): string {
  switch (s.phase) {
    case 'connecting':
      return s.message || t('sync.connecting');
    case 'folders': {
      // the folder being checked or counted, when the core says (the first pass after connecting, or a check for new mail)
      const f = s.folderId != null ? folderById(s.folderId) : undefined;
      return f ? t('sync.updatingFolder', { folder: f.displayName }) : t('sync.updatingFolders');
    }
    case 'headers':
      return s.total > 0 ? t('sync.syncingProgress', { done: s.done, total: s.total }) : t('sync.syncing');
    case 'bodies':
      return s.total > 0 ? t('sync.downloadingProgress', { done: s.done, total: s.total }) : t('sync.downloading');
    case 'error':
      return t('sync.error');
    case 'auth':
      return (accounts()?.find((a) => a.id === s.accountId)?.auth ?? 'password') !== 'password' ? t('sync.signInNeeded') : t('sync.passwordNeeded');
    case 'limited':
      return t('sync.limited');
    case 'offline':
      return t('sync.reconnecting');
    default:
      return t('sync.upToDate');
  }
}

// ------------------------------------------------------------- app version (fetched once)

const [appVersion, setAppVersion] = createSignal<string | null>(null);
api
  .appVersion()
  .then(setAppVersion)
  .catch(() => {
    /* no version line */
  });

// ------------------------------------------------------------- status footer

/**
 * Follow a changing value but emit at most once per `ms` (leading + trailing), so
 * progress digits don't flutter. Must run inside an owner.
 */
function throttled<T>(src: () => T, ms: number): () => T {
  const [v, setV] = createSignal<T>(untrack(src));
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest: T;
  createEffect(() => {
    latest = src();
    const wait = last + ms - performance.now();
    if (wait <= 0) {
      last = performance.now();
      setV(() => latest);
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = undefined;
        last = performance.now();
        setV(() => latest);
      }, wait);
    }
  });
  onCleanup(() => clearTimeout(timer));
  return v;
}

const isAttention = (p: string | undefined) => p === 'error' || p === 'auth';
/** Temporary server refusal (connection limit): shown as a warning, resolves on its own. */
const isWarning = (p: string | undefined) => p === 'limited';

/** Fixed-size 14px status glyph shared by the summary and the popover rows. */
function StatusGlyph(props: { phase: string }) {
  return (
    <span class="sf-icon" aria-hidden="true">
      <Switch fallback={<CheckIcon size={12} />}>
        <Match when={ACTIVE_PHASES.has(props.phase)}>
          <span class="spinner small" />
        </Match>
        <Match when={props.phase === 'error' || props.phase === 'limited'}>
          <AlertIcon size={13} />
        </Match>
        <Match when={props.phase === 'auth'}>
          <LockIcon size={12} />
        </Match>
      </Switch>
    </span>
  );
}

function ProgressTrack(props: { active: boolean; pct: number | null }) {
  return (
    <span class="sf-track" classList={{ active: props.active }} aria-hidden="true">
      <span
        class="sf-fill"
        classList={{ shown: props.active, indeterminate: props.active && props.pct == null }}
        style={{ transform: props.pct == null ? undefined : `scaleX(${props.pct})` }}
      />
    </span>
  );
}

/** One account in the status popover: fixed-height row (+ the error text when failing). */
function SyncPopoverRow(props: { account: Account; status: SyncStatus | undefined; waiting: number; onFix: () => void }) {
  const phase = () => props.status?.phase ?? 'idle';
  const active = () => ACTIVE_PHASES.has(phase());
  const pct = () => {
    const s = props.status;
    if (!s || !active() || s.total <= 0) return null;
    return Math.max(0, Math.min(1, s.done / s.total));
  };
  return (
    <div class="sp-item">
      <div class="sf-row sp-row" classList={{ error: isAttention(phase()), warn: isWarning(phase()), active: active() }}>
        <AccountDot account={props.account} size={22} />
        <span class="sf-email" title={props.account.email}>
          {accountName(props.account)}
        </span>
        <span class="sf-status sp-status">
          <StatusGlyph phase={phase()} />
          <span class="sf-text">{props.status ? syncLabel(props.status) : t('sync.upToDate')}</span>
          <Show when={phase() === 'auth'}>
            <button class="link-btn sf-fix" onClick={() => props.onFix()}>
              {t('sync.fix')}
            </button>
          </Show>
        </span>
        <ProgressTrack active={active()} pct={pct()} />
      </div>
      <Show when={(phase() === 'error' || phase() === 'limited' || phase() === 'offline') && props.status?.message}>
        <div class="sp-error" classList={{ warn: phase() !== 'error' }}>{props.status?.message}</div>
      </Show>
      <Show when={props.waiting > 0}>
        <div class="sp-waiting">{changesLabel(props.waiting)}</div>
      </Show>
    </div>
  );
}

/** The same in the address book: one account's contacts, and why they didn't sync. */
function ContactsPopoverRow(props: { link: GoogleLink; onFix: () => void }) {
  const account = () => (accounts() ?? []).find((a) => a.id === props.link.accountId);
  const phase = () => (checking() ? 'headers' : props.link.error ? 'error' : 'idle');
  return (
    <div class="sp-item">
      <div class="sf-row sp-row" classList={{ error: phase() === 'error', active: checking() }}>
        <Show when={account()}>{(a) => <AccountDot account={a()} size={22} />}</Show>
        <span class="sf-email" title={props.link.googleEmail}>
          {account() ? accountName(account()!) : props.link.googleEmail}
        </span>
        <span class="sf-status sp-status">
          <StatusGlyph phase={phase()} />
          <span class="sf-text">{checking() ? t('sync.updating') : props.link.error ? t('sync.error') : t('sync.upToDate')}</span>
          <Show when={phase() === 'error'}>
            <button class="link-btn sf-fix" onClick={() => props.onFix()}>
              {t('sync.fix')}
            </button>
          </Show>
        </span>
        <ProgressTrack active={checking()} pct={null} />
      </div>
      <Show when={props.link.error}>
        <div class="sp-error">{props.link.error}</div>
      </Show>
    </div>
  );
}

/** Per account, the changes waiting to be sent (`pending_actions`), asked every 2 s while a
 *  footer shows: a big batch of Gmail label changes goes at about one a second. */
const [pending, setPending] = createSignal<Record<number, number>>({});
let pendingUsers = 0;
let pendingTimer: ReturnType<typeof setInterval> | undefined;
function watchPending(): () => void {
  const ask = () =>
    api.pendingActions().then(
      (list) => {
        const next = Object.fromEntries(list.map((p) => [p.accountId, p.commands]));
        if (JSON.stringify(next) !== JSON.stringify(pending())) setPending(next);
      },
      () => {},
    );
  if (pendingUsers++ === 0) {
    void ask();
    pendingTimer = setInterval(ask, 2000);
  }
  return () => {
    if (--pendingUsers === 0) clearInterval(pendingTimer);
  };
}
const changesLabel = (n: number) => t('sync.changesToSend', { count: n });

/**
 * One fixed-height summary row pinned to the sidebar bottom; clicking it opens a popover
 * (overlay, never pushes layout) with per-account details.
 */
/** Sync status: the full-width summary row, or (compact, in the rail) just its glyph. */
export function SyncFooter(props: { compact?: boolean }) {
  const [open, setOpen] = createSignal(false);
  const [fixFor, setFixFor] = createSignal<Account | null>(null);
  onCleanup(watchPending());
  const checkLabel = () => (contactsStatus() ? t('sync.syncContacts') : t('sync.checkMail'));
  // (Mail's: not in the address book, where the row is about the contacts.)
  const waiting = () => contactsStatus() ? 0 : Object.values(pending()).reduce((n, c) => n + c, 0);
  let rowEl!: HTMLButtonElement;
  let popEl: HTMLDivElement | undefined;

  // Snapshot of every account's status, updated at most twice a second.
  const snap = throttled(
    () => (accounts() ?? []).map((a) => ({ account: a, status: syncByAccount[a.id] ? { ...syncByAccount[a.id]! } : undefined })),
    500,
  );

  const contactsSummary = () => {
    const failed = contactLinks().filter((l) => l.error).length;
    if (checking()) return { phase: 'headers', text: t('sync.updating'), active: true, pct: null as number | null };
    if (failed > 0) return { phase: 'error', text: t('sync.needAttention', { count: failed }), active: false, pct: null };
    return { phase: 'idle', text: t('sync.contactsUpToDate'), active: false, pct: null };
  };
  const summary = createMemo(() => {
    if (contactsStatus()) return contactsSummary();
    const list = snap();
    const attention = list.filter((x) => isAttention(x.status?.phase)).length;
    const activeList = list.filter((x) => x.status && ACTIVE_PHASES.has(x.status.phase));
    if (attention > 0) {
      return {
        phase: list.find((x) => x.status?.phase === 'auth') ? 'auth' : 'error',
        text: t('sync.needAttention', { count: attention }),
        active: false,
        pct: null as number | null,
      };
    }
    const limited = list.filter((x) => isWarning(x.status?.phase)).length;
    if (limited > 0) {
      return {
        phase: 'limited',
        text: t('sync.atLimit', { count: limited }),
        active: false,
        pct: null as number | null,
      };
    }
    // An export running: its progress, in the same row (nothing moves).
    const ex = exportNow();
    if (ex) {
      return { phase: 'headers', text: exportLabel(ex), active: true, pct: ex.total > 0 ? ex.done / ex.total : null };
    }
    // A check for new mail (the button, F5): until every account has answered it.
    if (activeList.length === 0 && checking()) return { phase: 'headers', text: t('sync.updating'), active: true, pct: null };
    if (activeList.length === 0) return { phase: 'idle', text: t('sync.allUpToDate'), active: false, pct: null };
    const counted = activeList.filter((x) => (x.status!.phase === 'headers' || x.status!.phase === 'bodies') && x.status!.total > 0);
    const done = counted.reduce((n, x) => n + x.status!.done, 0);
    const total = counted.reduce((n, x) => n + x.status!.total, 0);
    const pct = total > 0 ? Math.max(0, Math.min(1, done / total)) : null;
    let text: string;
    if (activeList.every((x) => x.status!.phase === 'offline')) {
      text = t('sync.reconnecting');
    } else if (activeList.length === 1) {
      const st = activeList[0]!.status!;
      text = st.phase === 'connecting' ? t('sync.updating') : syncLabel(st);
    } else if (total > 0) {
      text = t('sync.syncingAccounts', { count: activeList.length, done, total });
    } else {
      text = t('sync.updating');
    }
    return { phase: 'headers', text, active: true, pct };
  });

  // Changes waiting to be sent go in the same row, so nothing moves when they come and go:
  // alone ("460 changes to send", sending), or after what's syncing.
  const shown = createMemo(() => {
    const st = summary();
    const n = waiting();
    if (n === 0) return st;
    if (st.phase === 'idle') return { phase: 'headers', text: changesLabel(n), active: true, pct: null as number | null };
    return { ...st, text: `${st.text} · ${changesLabel(n)}` };
  });

  // Close on Esc / outside click while open.
  createEffect(() => {
    if (!open()) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (popEl?.contains(t) || rowEl.contains(t)) return;
      if ((t as Element).closest?.('.modal-backdrop')) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || fixFor()) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      rowEl.focus();
    };
    // Clicks in the email body (an iframe) only show up as the window losing focus.
    const onBlur = () => setOpen(false);
    window.addEventListener('blur', onBlur);
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKey, true);
    });
  });

  return (
    <footer class="sync-footer" classList={{ compact: !!props.compact }}>
      <Show when={open()}>
        <div class="sync-popover" classList={{ 'in-rail': !!props.compact }} ref={popEl} role="dialog" aria-label={contactsStatus() ? t('sync.contactsPopover') : t('sync.popover')}>
          <Show when={exportNow()}>
            {(ex) => (
              <div class="sp-export">
                <span class="sp-export-text">{exportLabel(ex())}</span>
                <button class="link-btn" onClick={cancelExport}>
                  {t('sync.stop')}
                </button>
              </div>
            )}
          </Show>
          <Show
            when={contactsStatus()}
            fallback={
              <For each={snap()}>
                {(x) => <SyncPopoverRow account={x.account} status={x.status} waiting={pending()[x.account.id] ?? 0} onFix={() => setFixFor(x.account)} />}
              </For>
            }
          >
            <For each={contactLinks()}>
              {(l) => (
                <ContactsPopoverRow
                  link={l}
                  onFix={() => {
                    setOpen(false);
                    openAccountServices(l.accountId);
                  }}
                />
              )}
            </For>
          </Show>
          <div class="sp-version">{appVersion() ? t('sync.version', { version: appVersion()! }) : '\u00a0'}</div>
        </div>
      </Show>
      <SettingsSyncRow compact={props.compact} />
      <Show when={updateStatus()?.ready}>
        {(v) => (
          <button
            class="sf-row sf-update"
            title={t('sync.updateReady', { version: v() })}
            onClick={() => restartToUpdate().catch((e) => showToast({ kind: 'error', text: errorMessage(e) }))}
          >
            <span class="sf-icon" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M13.5 8a5.5 5.5 0 1 1-1.7-4" />
                <path d="M13.5 2.5v3h-3" />
              </svg>
            </span>
            <Show when={!props.compact}>
              <span class="sf-text">{t('sync.restart')}</span>
            </Show>
          </button>
        )}
      </Show>
      <div class="sf-main">
      <button
        ref={rowEl}
        class="sf-row sf-summary"
        classList={{ error: isAttention(shown().phase), warn: isWarning(shown().phase), active: shown().active, open: open() }}
        aria-expanded={open()}
        aria-label={t('sync.status', { status: shown().text })}
        title={shown().text}
        onClick={() => setOpen((v) => !v)}
      >
        <StatusGlyph phase={shown().phase} />
        {/* The rail: the count on the glyph, over it (no room for the text). */}
        <Show when={props.compact && waiting() > 0}>
          <span class="sf-queue-badge" aria-hidden="true">
            {waiting() > 999 ? '999+' : fmtNum(waiting())}
          </span>
        </Show>
        <Show when={!props.compact}>
          <span class="sf-text sf-summary-text">{shown().text}</span>
          {/* room for the check button, which sits over it (a button can't hold a button) */}
          <span class="sf-check-room" aria-hidden="true" />
          <span class="sf-chevron" aria-hidden="true">
            <ChevronIcon size={12} />
          </span>
        </Show>
        <ProgressTrack active={shown().active} pct={shown().pct} />
      </button>
      <Show when={!props.compact}>
        <button
          class="sf-check"
          classList={{ spinning: checking() }}
          title={hint('check-mail') ? `${checkLabel()} (${hint('check-mail')})` : checkLabel()}
          aria-label={checkLabel()}
          disabled={checking()}
          onClick={checkNow}
        >
          <RefreshIcon size={13} />
        </button>
      </Show>
      </div>
      <Show when={fixFor()}>{(a) => <PasswordDialog account={a()} onClose={() => setFixFor(null)} />}</Show>
    </footer>
  );
}

/** `muted`: it's there but doesn't ask for attention (`quietCount`). `unsent`:
 *  messages of ours that couldn't be sent, in red (muted or not), in place of the count. */
function Badge(props: { n: number; muted?: boolean; unsent?: number }) {
  return (
    <Show when={props.unsent} fallback={
      <Show when={props.n > 0}>
        <span class="badge" classList={{ muted: props.muted }}>
          {props.n > 99_999 ? '99k+' : fmtNum(props.n)}
        </span>
      </Show>
    }>
      {(n) => (
        <span class="badge unsent" title={t('sidebar.unsent', { count: n() })} aria-label={t('sidebar.unsent', { count: n() })}>
          {fmtNum(n())}
        </span>
      )}
    </Show>
  );
}

/** Messages of ours in an account that couldn't be sent, for its header or marker, folded. */
export const unsentIn = (accountId: number) => (foldersByAccount[accountId] ?? []).reduce((n, f) => n + (f.role === 'sent' ? f.unsent : 0), 0);

/** A folder picked: slid out over the list (`Flyout`), the folders go away again, for the one
 *  already open too. */
function pickFolder(id: number) {
  selectFolder(id);
  setFlyout(false);
}

/** A folder's row: a special one (Inbox, Archive…) in its account, or a favorite. A special folder
 *  with subfolders (`node`) has a chevron in its left margin, so it lines up with those without. */
function FolderRow(props: { folder: Folder; depth: number; role?: boolean; fav?: boolean; node?: TreeNode }) {
  const kids = () => (props.node?.children.length ?? 0) > 0;
  // Not while a saved search's results are on screen: its row is the one marked then.
  const selected = () => selectedFolderId() === props.folder.id && !openSavedSearchId();
  const acct = () => (accounts() ?? []).find((a) => a.id === props.folder.accountId);
  const key = () => favKey(props.folder);
  const favMoving = () => props.fav && favDrag()?.key === key();
  return (
    <button
      class="folder"
      classList={{
        selected: selected(),
        role: !!props.role,
        'drop-target': msgDrag()?.targetId === props.folder.id,
        dragging: !!favMoving(),
        settling: !!props.fav && favSettling(),
      }}
      style={{ 'padding-left': `${12 + props.depth * 14 + 18}px`, ...(props.fav ? favDragStyle(key()) : {}) }}
      data-folder-id={props.folder.id}
      data-account-id={props.folder.accountId}
      data-fav-key={props.fav ? (key() ?? undefined) : undefined}
      {...(isInbox(props.folder) ? unreadMark(props.folder.accountId, badgeFor(props.folder)) : {})}
      aria-expanded={kids() ? isExpanded(props.node!) : undefined}
      onPointerDown={props.fav ? (e) => startFavDrag(e, key()) : undefined}
      onKeyDown={(e) => {
        if (kids() && !e.altKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
          if ((e.key === 'ArrowRight') !== isExpanded(props.node!)) toggleNode(props.node!);
          return;
        }
        // Alt+↑/↓ on a favorite: move it up/down among them (as for accounts).
        if (!props.fav || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        moveFavByKey(e, key());
      }}
      onClick={() => {
        if (favSuppressClick) {
          favSuppressClick = false;
          return;
        }
        pickFolder(props.folder.id);
      }}
      onContextMenu={(e) => folderMenu(e, props.folder)}
      title={
        props.fav
          ? `${props.folder.path.join(' / ')}\n${acct() ? accountTitle(acct()!) : ''}\n${dragToReorder()}`
          : props.folder.path.join(' / ')
      }
    >
      <Show when={kids()}>
        <span
          class="disclosure folder-kids"
          classList={{ open: isExpanded(props.node!) }}
          style={{ left: `${12 + props.depth * 14}px` }}
          onClick={(e) => {
            e.stopPropagation();
            toggleNode(props.node!);
          }}
        >
          <ChevronIcon size={12} />
        </span>
      </Show>
      <span class="folder-icon">
        <RoleIcon role={props.folder.role ?? (isInboxPath(props.folder) ? 'inbox' : null)} />
      </span>
      <span class="folder-name">{props.folder.displayName}</span>
      <Show when={props.fav && (accounts() ?? []).length > 1}>
        {/* Which account's: its name as the app shows it (its address unless the user named it;
            not the name mail goes out under, often the same for all of one person's accounts). */}
        <span class="folder-sub">{acct() ? accountName(acct()!) : ''}</span>
      </Show>
      <Badge n={badgeFor(props.folder)} muted={quietCount(props.folder)} unsent={props.folder.unsent} />
    </button>
  );
}

/** A saved search in Favorites: a tag's (its icon in the tag's color) or any other (its icon
 *  says what it's about: a sender, a recipient, an attachment, or a magnifier for the rest),
 *  with its unread count as a folder has. One nothing matches is dimmed (it stays in its place).
 *  Opens with its own query, scope and fields; reordered as folder favorites are. */
function SavedSearchRow(props: { search: SavedSearch }) {
  const key = () => searchKey(props.search);
  const tag = () => tagOf(props.search.query);
  const count = () => savedSearchCount(props.search.id);
  const empty = () => count()?.total === 0;
  const tip = () => {
    const c = count();
    const n = c
      ? `\n${c.total === 0 ? t('sidebar.nothingMatches') : c.unread ? t('sidebar.matchesUnread', { count: c.total, unread: c.unread }) : t('sidebar.matches', { count: c.total })}`
      : '';
    return `${props.search.query}\n${savedSearchWhere(props.search)}${n}\n${dragToReorder()}`;
  };
  return (
    <button
      class="saved-search"
      classList={{ selected: openSavedSearchId() === props.search.id, empty: empty(), dragging: favDrag()?.key === key(), settling: favSettling() }}
      style={{ 'padding-left': '30px', ...favDragStyle(key()) }}
      data-fav-key={key()}
      onPointerDown={(e) => startFavDrag(e, key())}
      onKeyDown={(e) => {
        if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) moveFavByKey(e, key());
      }}
      onClick={() => {
        if (favSuppressClick) {
          favSuppressClick = false;
          return;
        }
        setMainView('mail');
        openSavedSearch(props.search);
        setFlyout(false);
      }}
      onContextMenu={(e) => savedSearchMenu(e, props.search, e.currentTarget)}
      title={tip()}
    >
      <span class="folder-icon" style={tag() ? { color: tagInfo(tag()!).color } : undefined} classList={{ tagged: !!tag() }} data-kind={tag() ? 'tag' : (searchKindOf(props.search.query) ?? 'search')}>
        <Show when={tag()} fallback={<SavedSearchIcon query={props.search.query} />}>
          <TagIcon />
        </Show>
      </span>
      <span class="folder-name">{props.search.name}</span>
      <Badge n={count()?.unread ?? 0} />
    </button>
  );
}

function TreeItem(props: { node: TreeNode }) {
  const n = () => props.node;
  const hasKids = () => n().children.length > 0;
  const selectable = () => n().folder?.selectable ?? false;
  const selected = () => selectable() && selectedFolderId() === n().folder?.id && !openSavedSearchId();
  const open = () => isExpanded(n());
  return (
    <>
      <div
        class="folder"
        role="treeitem"
        tabIndex={0}
        aria-expanded={hasKids() ? open() : undefined}
        aria-selected={selected()}
        classList={{ selected: selected(), container: !selectable(), 'drop-target': !!n().folder && msgDrag()?.targetId === n().folder!.id }}
        style={{ 'padding-left': `${12 + n().depth * 14}px` }}
        data-folder-id={selectable() ? n().folder!.id : undefined}
        data-account-id={selectable() ? n().folder!.accountId : undefined}
        onClick={() => {
          const f = n().folder;
          if (f && f.selectable) pickFolder(f.id);
          else if (hasKids()) toggleNode(n());
        }}
        onContextMenu={(e) => {
          const f = n().folder;
          if (f) folderMenu(e, f);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.currentTarget.click();
          } else if (e.key === 'ArrowRight' && hasKids() && !open()) toggleNode(n());
          else if (e.key === 'ArrowLeft' && hasKids() && open()) toggleNode(n());
        }}
        title={n().folder?.path.join(' / ') ?? n().name}
      >
        <span
          class="disclosure"
          classList={{ open: open(), hidden: !hasKids() }}
          onClick={(e) => {
            e.stopPropagation();
            if (hasKids()) toggleNode(n());
          }}
        >
          <ChevronIcon size={12} />
        </span>
        <span class="folder-icon">
          <FolderIcon />
        </span>
        <span class="folder-name">{n().name}</span>
        <Show when={n().folder}>{(f) => <Badge n={badgeFor(f())} muted={quietCount(f())} unsent={f().unsent} />}</Show>
      </div>
      <Show when={hasKids() && open()}>
        <div role="group">
          <For each={n().children}>{(c) => <TreeItem node={c} />}</For>
        </div>
      </Show>
    </>
  );
}

// ------------------------------------------------------------- reordering favorites

/** A favorite being dragged to a new place among them (as accounts are, below). */
interface FavDrag {
  key: string;
  from: number;
  to: number;
  dy: number;
  /** one row's height (what the others shift by) */
  h: number;
}
const [favDrag, setFavDrag] = createSignal<FavDrag | null>(null);
const [favSettling, setFavSettling] = createSignal(false);
let favSuppressClick = false;

/** Alt+↑/↓ on a favorite: move it up/down among them (as for accounts). */
function moveFavByKey(e: KeyboardEvent, key: string | null) {
  if (key == null) return;
  e.preventDefault();
  const list = (e.currentTarget as HTMLElement).closest('.favorites');
  moveFavorite(key, favoriteIndex(key) + (e.key === 'ArrowUp' ? -1 : 1));
  // A moved row loses focus: back on it, so the keys can be pressed again.
  queueMicrotask(() => [...(list?.querySelectorAll<HTMLElement>('[data-fav-key]') ?? [])].find((r) => r.dataset.favKey === key)?.focus());
}

/** Press on a favorite (a folder or a saved search): a click opens it; moving 5px up or down
 *  drags it to a new place. */
function startFavDrag(e: PointerEvent, key: string | null) {
  // (A finger scrolls the list instead.)
  if (e.button !== 0 || e.pointerType === 'touch' || key == null) return;
  const list = (e.currentTarget as HTMLElement).closest('.favorites');
  if (!list) return;
  const rows = [...list.querySelectorAll<HTMLElement>(':scope > [data-fav-key]')];
  const from = rows.findIndex((r) => r === e.currentTarget);
  if (from < 0 || rows.length < 2) return;
  const mids = rows.map((r) => {
    const b = r.getBoundingClientRect();
    return b.top + b.height / 2;
  });
  const h = rows[1]!.getBoundingClientRect().top - rows[0]!.getBoundingClientRect().top;
  const startY = e.clientY;
  let started = false;
  const onMove = (ev: PointerEvent) => {
    const dy = ev.clientY - startY;
    if (!started) {
      if (Math.abs(dy) < 5) return;
      started = true;
      document.body.classList.add('dragging-account');
    }
    // Kept within the list; it swaps with a neighbour once past that row's middle.
    const lo = mids[0]! - mids[from]! - h / 2;
    const hi = mids[mids.length - 1]! - mids[from]! + h / 2;
    const d = Math.max(lo, Math.min(hi, dy));
    const mid = mids[from]! + d;
    let to = from;
    mids.forEach((m, j) => {
      if (j < from && mid < m) to = Math.min(to, j);
      if (j > from && mid > m) to = Math.max(to, j);
    });
    setFavDrag({ key, from, to, dy: d, h });
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    if (!started) return;
    document.body.classList.remove('dragging-account');
    favSuppressClick = true; // the click after a drag doesn't open the folder
    const d = favDrag();
    batch(() => {
      setFavSettling(true);
      setFavDrag(null);
      if (d && d.to !== d.from) moveFavorite(key, d.to);
    });
    requestAnimationFrame(() => requestAnimationFrame(() => setFavSettling(false)));
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

/** Where a favorite's row is drawn during a drag (the dragged one follows the pointer). */
function favDragStyle(key: string | null): Record<string, string> {
  const d = favDrag();
  if (!d || key == null) return {};
  if (d.key === key) return { transform: `translateY(${d.dy}px)` };
  const i = favoriteIndex(key);
  if (d.from < d.to && i > d.from && i <= d.to) return { transform: `translateY(${-d.h}px)` };
  if (d.to < d.from && i >= d.to && i < d.from) return { transform: `translateY(${d.h}px)` };
  return { transform: 'translateY(0)' };
}

// ------------------------------------------------------------- reordering accounts

/** An account header being dragged: where it started, where it would drop, how far it moved. */
interface AccountDrag {
  id: number;
  from: number;
  to: number;
  dy: number;
  /** the dragged section's height (what the others shift by) */
  h: number;
}
const [accountDrag, setAccountDrag] = createSignal<AccountDrag | null>(null);
/** Just dropped: the reorder lands without the shift animation (no jump). */
const [settling, setSettling] = createSignal(false);
let suppressClick = false;

/** Press on an account header: a click toggles it; moving 5px drags it to a new place. */
function startAccountDrag(e: PointerEvent, id: number, index: number) {
  // (A finger scrolls the list instead.)
  if (e.button !== 0 || e.pointerType === 'touch') return;
  const container = (e.currentTarget as HTMLElement).closest('.sidebar-scroll');
  if (!container) return;
  const sections = [...container.querySelectorAll<HTMLElement>(':scope > .account')];
  const rects = sections.map((el) => el.getBoundingClientRect());
  /** Middle of each account's header row: what the dragged header has to pass to swap
   *  (not the middle of an expanded account's whole folder list). */
  const headMids = sections.map((el) => {
    const r = (el.querySelector('.account-head') ?? el).getBoundingClientRect();
    return r.top + r.height / 2;
  });
  const me = rects[index];
  if (!me) return;
  const startY = e.clientY;
  let started = false;
  const onMove = (ev: PointerEvent) => {
    const dy = ev.clientY - startY;
    if (!started) {
      if (Math.abs(dy) < 5) return;
      started = true;
      document.body.classList.add('dragging-account');
    }
    // Drop target: once the dragged header passes a neighbour's header, they swap places.
    const head = headMids[index]! + dy;
    let to = index;
    headMids.forEach((mid, j) => {
      if (j < index && head < mid) to = Math.min(to, j);
      if (j > index && head > mid) to = Math.max(to, j);
    });
    setAccountDrag({ id, from: index, to, dy, h: me.height });
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    if (!started) return;
    document.body.classList.remove('dragging-account');
    suppressClick = true; // the header's click after a drag isn't a toggle
    const d = accountDrag();
    batch(() => {
      setSettling(true);
      setAccountDrag(null);
      if (d && d.to !== d.from) moveAccount(d.id, d.to);
    });
    requestAnimationFrame(() => requestAnimationFrame(() => setSettling(false)));
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

/** Where an account section is drawn during a drag (the dragged one follows the pointer). */
function dragStyle(id: number, index: number): Record<string, string> | undefined {
  const d = accountDrag();
  if (!d) return undefined;
  if (d.id === id) return { transform: `translateY(${d.dy}px)` };
  if (d.from < d.to && index > d.from && index <= d.to) return { transform: `translateY(${-d.h}px)` };
  if (d.to < d.from && index >= d.to && index < d.from) return { transform: `translateY(${d.h}px)` };
  return { transform: 'translateY(0)' };
}

function AccountSection(props: { account: Account; index: number }) {
  const folders = () => foldersByAccount[props.account.id] ?? [];
  // Rebuild structure only when the folder *shape* changes; counts update in place
  // because nodes hold the (reconciled, stable) store proxies.
  const shape = createMemo(() =>
    folders()
      .map((f) => `${f.id}|${f.path.join('\u0001')}|${f.selectable}|${f.role}|${f.displayName}`)
      .join('\n'),
  );
  const layout = createMemo(() => {
    shape();
    return untrack(() => folderLayout(props.account.id, folders()));
  });
  const roles = () => layout().roles.map((n) => n.folder!);
  const tree = () => layout().tree;
  const collapsed = () => !!ui.collapsedAccounts[props.account.id];
  const status = () => syncByAccount[props.account.id];
  const totalUnread = createMemo(() => roles().find((f) => f.role === 'inbox' || isInboxPath(f))?.unread ?? 0);
  // The account holding the selected folder stands out; the others step back.
  const current = () => folderById(selectedFolderId())?.accountId === props.account.id;
  return (
    <section
      class="account"
      classList={{ current: current(), dragging: accountDrag()?.id === props.account.id, settling: settling() }}
      style={dragStyle(props.account.id, props.index)}
      data-account-id={props.account.id}
    >
      <button
        class="account-head"
        onPointerDown={(e) => startAccountDrag(e, props.account.id, props.index)}
        onKeyDown={(e) => {
          // Alt+↑/↓: move this account up/down (the keyboard way to reorder)
          if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
            e.preventDefault();
            const id = props.account.id;
            const nav = (e.currentTarget as HTMLElement).closest('.sidebar-scroll');
            moveAccount(id, props.index + (e.key === 'ArrowUp' ? -1 : 1));
            // Reordering moves sections in the DOM, and a moved element loses focus: put it
            // back on this account's header so Alt+↑/↓ can be pressed again.
            queueMicrotask(() => nav?.querySelector<HTMLElement>(`.account[data-account-id="${id}"] > .account-head`)?.focus({ preventScroll: false }));
          }
        }}
        onClick={() => {
          if (suppressClick) {
            suppressClick = false;
            return;
          }
          toggleAccount(props.account.id);
        }}
        onContextMenu={(e) => accountMenu(e, props.account)}
        aria-expanded={!collapsed()}
        title={`${accountTitle(props.account)}\n${dragToReorder()}`}
        data-account-id={props.account.id}
        {...(collapsed() ? unreadMark(props.account.id, totalUnread()) : {})}
      >
        <span class="disclosure" classList={{ open: !collapsed() }}>
          <ChevronIcon size={12} />
        </span>
        <AccountDot account={props.account} size={16} />
        <span class="account-name">{accountName(props.account)}</span>
        <Show when={props.account.muted}>
          <span class="acct-muted" title={t('sidebar.muted')} aria-label={t('sidebar.muted')}>
            <BellOffIcon size={12} />
          </span>
        </Show>
        {/* Always-reserved slot so the header never shifts when a problem appears. */}
        <span class="acct-flag" aria-hidden={!isAttention(status()?.phase)}>
          <Show when={status()?.phase === 'auth'}>
            <LockIcon size={12} />
          </Show>
          <Show when={status()?.phase === 'error'}>
            <AlertIcon size={12} />
          </Show>
          <Show when={status()?.phase === 'limited'}>
            <span class="acct-flag-warn" title={t('sidebar.connectionLimit')}>
              <AlertIcon size={12} />
            </span>
          </Show>
        </span>
        <Show when={collapsed()}>
          <Badge n={totalUnread()} muted={props.account.muted} unsent={unsentIn(props.account.id)} />
        </Show>
      </button>
      <Show when={!collapsed()}>
        <div class="folders" role="tree">
          <For each={layout().roles}>
            {(n) => (
              <>
                <FolderRow folder={n.folder!} depth={0} role node={n} />
                <Show when={n.children.length > 0 && isExpanded(n)}>
                  <div role="group">
                    <For each={n.children}>{(c) => <TreeItem node={c} />}</For>
                  </div>
                </Show>
              </>
            )}
          </For>
          <Show when={tree().length > 0}>
            <For each={tree()}>{(n) => <TreeItem node={n} />}</For>
          </Show>
        </div>
      </Show>
    </section>
  );
}

export function Sidebar(props: { flyout?: boolean }) {
  // Mail, Chats or the address book: the sidebar lists the mailboxes' folders, the accounts with
  // chats, or whose contacts.
  const contacts = () => mainView() === 'contacts';
  const inChats = () => mainView() === 'chats';
  const title = () => (contacts() ? t('sidebar.contacts') : inChats() ? t('chat.chats') : t('sidebar.mailboxes'));
  let scrollEl: HTMLDivElement | undefined;
  const scroller = (el: HTMLDivElement) => (scrollEl = el);
  const beyond = unreadBeyond({ scroller: () => scrollEl });
  return (
    <nav class="sidebar" classList={{ flyout: !!props.flyout }} aria-label={title()}>
      <div class="sidebar-top" data-tauri-drag-region={DRAG}>
        {/* First, where the rail has it (left of the title, at the rail button's place), so
            folding and unfolding leave it under the pointer, and the buttons keep their order. */}
        <button
          class="icon-btn sidebar-toggle"
          onClick={() => toggleSidebar()}
          title={`${props.flyout ? t('sidebar.keepOpen') : t('sidebar.collapse')} (${hint('rail')})`}
          aria-label={props.flyout ? t('sidebar.keepOpen') : t('sidebar.collapse')}
        >
          <SidebarIcon size={17} fold={!props.flyout} />
        </button>
        <span class="sidebar-title" data-tauri-drag-region={DRAG}>
          {title()}
        </span>
        <span class="sidebar-top-btns">
          <SettingsButton class="icon-btn" />
          <MailButton class="icon-btn" />
          <ChatsButton class="icon-btn" />
          <button
            class="icon-btn"
            classList={{ on: contacts() }}
            onClick={() => setMainView('contacts')}
            title={`${t('sidebar.addressBook')} (${hint('contacts')})`}
            aria-label={t('sidebar.addressBook')}
            aria-pressed={contacts()}
          >
            <PeopleIcon />
          </button>
        </span>
      </div>
      <div class="sidebar-scroll" ref={scroller}>
        {beyond.top}
        {/* Chats: their accounts to choose from, or with one, the chat list itself. */}
        <Show when={!inChats()} fallback={<Show when={chatsToChoose()} fallback={<ChatList aside />}><ChatAccounts /></Show>}>
        <Show
          when={contacts()}
          fallback={
            <>
              <Show when={favorites().length > 0}>
                <section class="favorites" classList={{ pinned: pinFavorites() }} aria-label={t('sidebar.favorites')}>
                  <div class="fav-head">{t('sidebar.favorites')}</div>
                  <For each={favorites()}>
                    {(x) => (x.folder ? <FolderRow folder={x.folder} depth={0} role={!!x.folder.role || isInboxPath(x.folder)} fav /> : <SavedSearchRow search={x.search!} />)}
                  </For>
                </section>
              </Show>
              <For each={accounts() ?? []}>{(a, i) => <AccountSection account={a} index={i()} />}</For>
            </>
          }
        >
          {/* Nothing to choose: the address book's list, not a lone "All contacts". */}
          <Show when={sourcesToChoose()} fallback={<ContactList aside />}>
            <ContactSources />
          </Show>
        </Show>
        </Show>
        {beyond.bottom}
      </div>
      <SyncFooter />
    </nav>
  );
}

/** Unread mail in every account's Inbox, muted ones apart. */
const unreadInInboxes = () =>
  (accounts() ?? [])
    .filter((a) => !a.muted)
    .flatMap((a) => (foldersByAccount[a.id] ?? []).filter(isInbox))
    .reduce((n, f) => n + badgeFor(f), 0);

/** Mail: in the sidebar's top or on the rail. In another view, where no folder shows its count,
 *  with how much unread mail the Inboxes have. */
export function MailButton(props: { class: string; size?: number }) {
  const on = () => mainView() === 'mail';
  const n = () => (on() ? 0 : unreadInInboxes());
  const unread = () => (n() > 0 ? t('sidebar.mailUnread', { n: fmtNum(n()) }) : undefined);
  return (
    <button
      class={props.class}
      classList={{ on: on() }}
      onClick={() => setMainView('mail')}
      title={[t('sidebar.mail'), unread()].filter(Boolean).join(' · ')}
      aria-label={t('sidebar.mail')}
      aria-description={unread()}
      aria-pressed={on()}
    >
      <MailIcon size={props.size} />
      <Show when={n() > 0}>
        <span class="rail-badge" aria-hidden="true">
          {n() > 99 ? '99+' : n()}
        </span>
      </Show>
    </button>
  );
}

/** Settings, before Mail / Chats / Address book: a window of its own, so it's never the one
 *  showing. Not on a Mac, whose menu bar has it; elsewhere there's none to look in. */
export function SettingsButton(props: { class: string; size?: number }) {
  return (
    <Show when={platform !== 'macos'}>
      <button class={props.class} onClick={() => openSettings()} title={`${t('sidebar.settings')} (${hint('settings')})`} aria-label={t('sidebar.settings')}>
        <SettingsIcon size={props.size} />
      </button>
    </Show>
  );
}

/** Chats (#131): the button for every conversation shown as a chat, beside Mail (only once there
 *  are some), with how many have unread mail; in the sidebar's top or on the rail. */
export function ChatsButton(props: { class: string; size?: number }) {
  const on = () => mainView() === 'chats';
  const n = () => unreadChats();
  const label = () => (n() > 0 ? `${t('chat.chats')}, ${t('chat.unreadChats', { n: fmtNum(n()) })}` : t('chat.chats'));
  return (
    <Show when={chats().length > 0 || on()}>
      <button
        class={props.class}
        classList={{ on: on() }}
        onClick={() => setMainView('chats')}
        title={t('chat.chatsTitle')}
        aria-label={label()}
        aria-pressed={on()}
      >
        <ChatIcon size={props.size} />
        <Show when={n() > 0}>
          <span class="rail-badge" aria-hidden="true">
            {n() > 99 ? '99+' : n()}
          </span>
        </Show>
      </button>
    </Show>
  );
}

/** In Chats, in place of the folders: every account's chats, or one account's (with more than
 *  one account that has some), with how many have unread mail. */
function ChatAccounts() {
  const withChats = accountsWithChats;
  return (
    <div class="folders chat-accounts" role="list">
      <button class="folder" classList={{ selected: chatsAccount() == null }} onClick={() => setChatsAccount(null)}>
        <span class="folder-icon">
          <ChatsIcon size={16} />
        </span>
        <span class="folder-name">{t('chat.allChats')}</span>
        <Badge n={unreadChats()} />
      </button>
      <Show when={withChats().length > 1}>
        <For each={withChats()}>
          {(a) => (
            <button class="folder" classList={{ selected: chatsAccount() === a.id }} onClick={() => setChatsAccount(a.id)}>
              <span class="folder-icon">
                <AccountDot account={a} size={16} />
              </span>
              <span class="folder-name">{accountName(a)}</span>
              <Badge n={unreadChats(a.id)} muted={mutedAccount(a.id)} />
            </button>
          )}
        </For>
      </Show>
    </div>
  );
}
