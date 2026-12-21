import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack } from 'solid-js';
import { api, errorMessage, events, type Action, type MessageSummary, type SenderPage } from '../api';
import { folderById, revealMessage, selectedMessageId, selectedThread, setSenderPane } from '../state';
import { smartDate } from '../lib/format';
import { commandFor, hint, label } from '../lib/shortcuts';
import { ArchiveIcon, CloseIcon, ForwardIcon, MoveIcon, ReadIcon, TrashIcon } from './Icons';
import { platform } from '../lib/platform';
import { advancePastRemoved, applyIn, moveTargetName, registerSenderSelectAll, runShortcut, UNDO_WINDOW_MS } from '../lib/actions';
import { forwardAsAttachments } from '../lib/compose';
import { hideToast, showToast } from './Toast';
import { cardFor, loadCards } from '../lib/addressBook';
import { openContacts } from './ContactsView';
import { confirmDialog, confirmMoveOut, MovePicker } from './Actions';
import { t } from '../locales';

// The sender pane (eM Client's contact sidebar, for mail): everything from the sender of the
// message on screen, in every folder but Trash and Spam, newest first. Pick some (⌘/Ctrl-click,
// ⇧-click a range, ⌘/Ctrl+A all) to archive, delete, move, mark read or forward them at once:
// clearing out a newsletter takes two keys.

const PAGE = 300;

interface Who {
  accountId: number;
  addr: string;
}

export function SenderPane() {
  const [page, setPage] = createSignal<SenderPage | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [picked, setPicked] = createSignal<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = createSignal(false);
  /** The Move button, while its folder picker is open. */
  const [movePicker, setMovePicker] = createSignal<HTMLElement | null>(null);
  /** The one clicked last (for ⇧-click ranges). */
  let anchor: number | null = null;
  let who: Who | null = null;
  /** The message whose sender is being looked up (followed), until that lookup is in. */
  let following: { messageId: number } | null = null;
  let seq = 0;

  /** The message the pane follows: the one open, or the conversation's newest. */
  const source = createMemo(() => selectedMessageId() ?? selectedThread()?.latestMessageId ?? null);

  async function load(from: { messageId: number } | Who, limit: number, keepPicked: boolean) {
    const my = ++seq;
    setLoading(true);
    try {
      const p = await api.senderMessages(from, 0, limit);
      if (my !== seq) return;
      if (from === following) following = null;
      const same = !!p && !!who && p.accountId === who.accountId && p.addr.toLowerCase() === who.addr.toLowerCase();
      batch(() => {
        setError(null);
        if (!p) {
          if (!('messageId' in from)) setPage(null);
          return;
        }
        who = { accountId: p.accountId, addr: p.addr };
        setPage(p);
        if (!same || !keepPicked) {
          setPicked(new Set<number>());
          anchor = null;
        } else {
          const ids = new Set(p.messages.map((m) => m.id));
          setPicked(new Set([...picked()].filter((id) => ids.has(id))));
        }
      });
    } catch (e) {
      if (my === seq) setError(errorMessage(e));
    } finally {
      if (my === seq) setLoading(false);
    }
  }

  // Follow the message on screen (a moment after it settles: arrowing down the list shouldn't
  // ask for every sender on the way).
  let follow: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on(source, (id) => {
      clearTimeout(follow);
      if (id == null) return;
      follow = setTimeout(() => {
        following = { messageId: id };
        void load(following, PAGE, true);
      }, 120);
    }),
  );
  onCleanup(() => clearTimeout(follow));

  // Mail changed (arrived, deleted, read here or elsewhere): look again, keeping what's ticked.
  // While a new message's sender is still being looked up (the overview moved on after a
  // delete, say), that one: the sender shown is on its way out, and looking again for it would
  // come in last and put it back.
  let again: ReturnType<typeof setTimeout> | undefined;
  const un = events.onMessagesChanged(() => {
    clearTimeout(again);
    again = setTimeout(() => {
      const target = following ?? who;
      if (target) void load(target, Math.max(PAGE, untrack(page)?.messages.length ?? 0), true);
    }, 300);
  });
  onCleanup(() => {
    clearTimeout(again);
    void un.then((f) => f());
  });

  const rows = () => page()?.messages ?? [];
  const total = () => page()?.total ?? 0;
  const allPicked = () => rows().length > 0 && rows().every((m) => picked().has(m.id));
  const modKey = (e: MouseEvent | KeyboardEvent) => (platform === 'macos' ? e.metaKey : e.ctrlKey);
  let listEl!: HTMLDivElement;
  let moveBtn!: HTMLButtonElement;
  /** The move picker was opened with the keymap's Move key (in the list), not the button. */
  let openedByKey = false;

  /** A click on row `i`: just it (and open it), ⌘/Ctrl one more or one less, ⇧ a range. */
  function click(m: MessageSummary, i: number, e: MouseEvent) {
    listEl.focus({ preventScroll: true });
    if (e.shiftKey) {
      const a = anchor != null ? rows().findIndex((r) => r.id === anchor) : -1;
      const from = a >= 0 ? a : i;
      const [lo, hi] = from < i ? [from, i] : [i, from];
      const next = new Set(modKey(e) ? picked() : []);
      for (const r of rows().slice(lo, hi + 1)) next.add(r.id);
      setPicked(next);
      return;
    }
    anchor = m.id;
    if (modKey(e)) {
      const next = new Set(picked());
      if (next.has(m.id)) next.delete(m.id);
      else next.add(m.id);
      setPicked(next);
      return;
    }
    setPicked(new Set([m.id]));
    revealMessage(m.folderId, m.id);
  }

  /** Every one there is (more than the pane may have loaded). The keys go to the panel's list:
   *  the Select all button clicked goes as they're picked, and the keys with it (to the folder's
   *  list, whose Delete would take its open message, not these, without asking). */
  async function pickEverything() {
    if (!who) return;
    listEl.focus({ preventScroll: true });
    if (total() > rows().length) await load(who, total(), true);
    setPicked(new Set(rows().map((m) => m.id)));
  }
  registerSenderSelectAll(() => void pickEverything());
  onCleanup(() => registerSenderSelectAll(null));

  function forward() {
    const chosen = rows().filter((m) => picked().has(m.id));
    const accountId = page()?.accountId;
    if (!chosen.length || accountId == null) return;
    forwardAsAttachments(accountId, chosen.map((m) => ({ id: m.id, subject: m.subject, size: m.size ?? 0 })));
  }

  /** Make row `i` the one the keys are at: just it (and open it), or with ⇧ one more picked. */
  function stepTo(i: number, extend: boolean) {
    const m = rows()[Math.max(0, Math.min(rows().length - 1, i))];
    if (!m) return;
    const k = rows().indexOf(m);
    if (extend) {
      const next = new Set(picked());
      next.add(m.id);
      setPicked(next);
      anchor = m.id;
    } else click(m, k, new MouseEvent('click'));
    listEl.querySelectorAll('.sp-row')[k]?.scrollIntoView({ block: 'nearest' });
  }

  /** The panel's keys: the list's own (from the keymap, lib/shortcuts.ts) on what's picked here,
   *  not on the list's selection. With none or one picked (the one open), the rest (reply,
   *  snooze, tags, undo…) act on the open message, as they do from the list. */
  function onKey(e: KeyboardEvent) {
    if (e.defaultPrevented || e.altKey) return;
    const at = rows().findIndex((r) => r.id === anchor);
    const cmd = commandFor(e);
    const chosen = rows().filter((m) => picked().has(m.id));
    const some = chosen.length > 0;
    const pageRows = Math.max(1, Math.floor(listEl.clientHeight / (listEl.querySelector<HTMLElement>('.sp-row')?.offsetHeight || 48)) - 1);
    if (modKey(e) && !e.shiftKey && e.key.toLowerCase() === 'a') {
      void pickEverything();
    } else if (e.key === 'Escape' && some) {
      setPicked(new Set<number>());
    } else if ((e.key === 'Delete' || e.key === 'Backspace' || cmd === 'delete') && some) {
      void act({ kind: 'trash' });
    } else if (cmd === 'archive' && some) {
      void act({ kind: 'archive' });
    } else if (cmd === 'move' && some) {
      if (!busy()) {
        openedByKey = true;
        setMovePicker(moveBtn);
      }
    } else if (cmd === 'spam' && some) {
      void act({ kind: 'spam' });
    } else if (cmd === 'unread' && some) {
      // As in the list: any unread makes them all read, else all unread.
      void act({ kind: chosen.some((m) => m.unread) ? 'read' : 'unread' });
    } else if (cmd === 'star' && some) {
      void act({ kind: chosen.some((m) => !m.flagged) ? 'flag' : 'unflag' });
    } else if ((cmd === 'forward' || cmd === 'forward-attachment') && chosen.length > 1) {
      forward();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || cmd === 'next' || cmd === 'prev') {
      stepTo(at + (e.key === 'ArrowDown' || cmd === 'next' ? 1 : -1), e.shiftKey);
    } else if (cmd === 'first' || cmd === 'last') {
      stepTo(cmd === 'first' ? 0 : rows().length - 1, false);
    } else if (cmd === 'page-down' || cmd === 'page-up') {
      stepTo(Math.max(0, at) + (cmd === 'page-down' ? pageRows : -pageRows), false);
    } else if (chosen.length > 1 || (chosen.length === 1 && chosen[0]!.id !== source()) || !runShortcut(e)) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  /** Apply `action` to the ticked ones: one action per folder they're in, one Undo for all.
   *  `folder`: a move's folder's name; `button`: marked with the button (not by key). */
  async function act(action: Action, how: { folder?: string; button?: boolean } = {}) {
    const chosen = rows().filter((m) => picked().has(m.id));
    if (!chosen.length || busy()) return;
    if (action.kind === 'trash' && chosen.length > 1) {
      const count = chosen.length;
      if (!(await confirmDialog(t('senderPane.deleteConfirm', { count, name: name() }), t('senderPane.deleteButton', { count })))) return;
    }
    // Moving: those already in the folder stay as they are.
    const moving = action.kind === 'move' ? chosen.filter((m) => m.folderId !== action.targetFolderId) : chosen;
    if (!moving.length) {
      showToast({ kind: 'ok', text: t('senderPane.alreadyIn', { folder: how.folder ?? '' }), ms: 3000 });
      return;
    }
    const byFolder = new Map<number, number[]>();
    for (const m of moving) byFolder.set(m.folderId, [...(byFolder.get(m.folderId) ?? []), m.id]);
    setBusy(true);
    const ops: number[] = [];
    let putBack: (() => void) | null = null;
    let settled = () => {};
    let changed = false;
    try {
      // Deleting what's open here: the overview moves on to the next email, as its own Delete does.
      // Finding the next one failing (the conversation changed meanwhile) doesn't stop the
      // delete: the reader just doesn't move on.
      if (action.kind === 'trash' || action.kind === 'archive' || action.kind === 'move' || action.kind === 'spam') {
        const adv = await advancePastRemoved(moving).catch(() => null);
        putBack = adv?.putBack ?? null;
        settled = adv?.settled ?? settled;
      }
      // All at once: each can be undone only for a while after it's made (UNDO_WINDOW_MS), so
      // the first mustn't wait on the others.
      const started = Date.now();
      const results = await Promise.all([...byFolder].map(([folderId, ids]) => applyIn(action, ids, folderId)));
      settled();
      for (const res of results) {
        if (res.opId != null) {
          changed = true;
          if (res.undoable) ops.push(res.opId);
        }
      }
      // Undo offered only while it can still work (less a moment for the click to get there).
      const undoLeft = ops.length ? started + UNDO_WINDOW_MS - 300 - Date.now() : 0;
      // Marked: no toast (the rows show it). The Mark read button clears the picks; marked by key
      // they stay, to mark back with the same key.
      if (action.kind === 'read' || action.kind === 'unread' || action.kind === 'flag' || action.kind === 'unflag') {
        if (how.button) setPicked(new Set<number>());
        return;
      }
      setPicked(new Set<number>());
      if (!changed) putBack?.();
      const n = moving.length;
      const toast = showToast({
        kind: 'ok',
        text:
          action.kind === 'spam'
            ? t('senderPane.spam', { count: n })
            : action.kind === 'move'
            ? t('senderPane.moved', { count: n, folder: how.folder ?? '' }) +
              (chosen.length > n ? t('senderPane.alreadyThere', { count: chosen.length - n }) : '')
            : action.kind === 'archive'
            ? t('senderPane.archived', { count: n })
            : t('senderPane.deleted', { count: n }),
        action: undoLeft >= 1000
          ? {
              label: t('common.undo'),
              run: () => {
                hideToast(toast);
                void Promise.all(ops.map((op) => api.undoAction(op))).then(
                  () => putBack?.(),
                  (e) => showToast({ kind: 'error', text: errorMessage(e) }),
                );
              },
            }
          : undefined,
        ms: undoLeft >= 1000 ? undoLeft : 5000,
      });
    } catch (e) {
      settled();
      putBack?.();
      showToast({ kind: 'error', text: errorMessage(e) });
    } finally {
      settled();
      setBusy(false);
    }
  }

  const name = () => page()?.name || page()?.addr || '';
  void loadCards().catch(() => {});

  return (
    <aside class="sender-pane" aria-label={t('senderPane.label')}>
      <header class="sp-head">
        <div class="sp-who">
          <Show when={page()} fallback={<div class="sp-name sp-dim">{t('senderPane.sender')}</div>}>
            <div class="sp-name" title={name()}>
              {name()}
            </div>
            <div class="sp-addr" title={page()!.addr}>
              {page()!.addr}
            </div>
            <Show
              when={cardFor(page()!.addr)}
              fallback={
                <button class="link-btn sp-card" onClick={() => openContacts({ name: page()!.name, email: page()!.addr })}>
                  {t('senderPane.addToContacts')}
                </button>
              }
            >
              {(c) => (
                <button class="link-btn sp-card" title={t('senderPane.openInAddressBook')} onClick={() => openContacts({ id: c().id })}>
                  {t('senderPane.inContacts')}
                </button>
              )}
            </Show>
          </Show>
        </div>
        <button class="icon-btn" title={`${t('common.close')} (${hint('sender')})`} aria-label={t('senderPane.close')} onClick={() => setSenderPane(false)}>
          <CloseIcon />
        </button>
      </header>
      <Show
        when={page()}
        fallback={
          <div class="sp-empty">{error() ?? (loading() ? '' : t('senderPane.empty'))}</div>
        }
      >
        <div class="sp-bar">
          <span class="sp-all">
            <Show when={picked().size > 0} fallback={t('senderPane.messages', { count: total() })}>
              {t('senderPane.picked', { picked: picked().size, total: total() })}
            </Show>
          </span>
          <span class="sp-fill" />
          <Show
            when={picked().size > 0}
            fallback={
              <button class="link-btn sp-select-all" title={`${t('senderPane.selectAll')} (${label('Mod+A').join('')})`} onClick={() => void pickEverything()}>
                {t('senderPane.selectAll')}
              </button>
            }
          >
            <button class="icon-btn" title={t('senderPane.forward')} aria-label={t('senderPane.forward')} disabled={busy()} onClick={forward}>
              <ForwardIcon />
            </button>
            <button class="icon-btn" title={t('senderPane.markRead')} aria-label={t('senderPane.markRead')} disabled={busy()} onClick={() => void act({ kind: 'read' }, { button: true })}>
              <ReadIcon />
            </button>
            <button
              class="icon-btn"
              title={t('senderPane.moveTo')}
              aria-label={t('senderPane.moveToFolder')}
              aria-haspopup="dialog"
              aria-expanded={!!movePicker()}
              ref={moveBtn}
              disabled={busy()}
              onClick={(e) => {
                openedByKey = false;
                setMovePicker(movePicker() ? null : e.currentTarget);
              }}
            >
              <MoveIcon />
            </button>
            <button class="icon-btn" title={t('senderPane.archive')} aria-label={t('senderPane.archive')} disabled={busy()} onClick={() => void act({ kind: 'archive' })}>
              <ArchiveIcon />
            </button>
            <button class="icon-btn sp-delete" title={t('senderPane.delete')} aria-label={t('senderPane.delete')} disabled={busy()} onClick={() => void act({ kind: 'trash' })}>
              <TrashIcon />
            </button>
          </Show>
        </div>
        <Show when={movePicker()}>
          {(btn) => (
            <MovePicker
              accountId={page()!.accountId}
              excludeFolderId={-1}
              messageIds={rows()
                .filter((m) => picked().has(m.id))
                .slice(0, 200)
                .map((m) => m.id)}
              anchor={btn()}
              onClose={(refocus) => {
                const b = btn();
                setMovePicker(null);
                // Back where it was opened from: the button, or the list when opened by key.
                if (refocus) (openedByKey ? listEl : b).focus();
              }}
              onPick={(dest) => {
                setMovePicker(null);
                const from = page()!.accountId;
                void confirmMoveOut(from, dest).then((yes) => {
                  if (yes) void act({ kind: 'move', targetFolderId: dest.id }, { folder: moveTargetName(dest.id, from) });
                });
              }}
            />
          )}
        </Show>
        <Show when={allPicked() && total() > rows().length}>
          <button class="link-btn sp-everything" onClick={() => void pickEverything()}>
            {t('senderPane.selectAllCount', { count: total() })}
          </button>
        </Show>
        <div
          class="sp-list"
          role="listbox"
          aria-multiselectable="true"
          aria-label={t('senderPane.label')}
          tabIndex={0}
          ref={listEl}
          onKeyDown={onKey}
        >
          <For each={rows()}>
            {(m, i) => (
              <div
                role="option"
                aria-selected={picked().has(m.id)}
                class="sp-row"
                data-id={m.id}
                classList={{ unread: m.unread, on: picked().has(m.id), current: m.id === source() }}
                onMouseDown={(e) => e.shiftKey && e.preventDefault()}
                onClick={(e) => click(m, i(), e)}
              >
                <div class="sp-text">
                  <div class="sp-line1">
                    <span class="sp-subject">{m.subject || t('common.noSubject')}</span>
                    <span class="sp-date">{smartDate(m.date)}</span>
                  </div>
                  <div class="sp-line2">
                    <span class="sp-folder">{folderById(m.folderId)?.displayName ?? ''}</span>
                    <Show when={m.snippet}>
                      <span class="sp-snippet"> — {m.snippet}</span>
                    </Show>
                  </div>
                </div>
              </div>
            )}
          </For>
          <Show when={total() > rows().length}>
            <button class="link-btn sp-more" onClick={() => who && void load(who, rows().length + PAGE, true)}>
              {t('senderPane.showMore', { count: total() - rows().length })}
            </button>
          </Show>
        </div>
      </Show>
    </aside>
  );
}
