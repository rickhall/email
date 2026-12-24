import { createEffect, createMemo, createResource, createSignal, For, onCleanup, onMount, Show, untrack } from 'solid-js';
import { Modal } from './Modal';
import { hint, label, menuKey } from '../lib/shortcuts';
import { Portal } from 'solid-js/web';
import { api, errorMessage, type Folder, type FolderRole } from '../api';
import { fmtNum } from '../lib/format';
import { definedTags, TagMenu } from './Tags';
import { SnoozeMenu } from './Snooze';
import { showToast } from './Toast';
import { clearHeaderHandler, runAction, runCopy, setHeaderHandler, type BarCommand } from '../lib/actions';
import { accountName, accounts, foldersByAccount, folderById, keywordsOk } from '../state';
import { graphMissing, offerGraph } from './GraphOffer';
import { ArchiveIcon, ClockIcon, DeleteForeverIcon, ForwardIcon, InboxIcon, JunkIcon, MoreIcon, MoveIcon, ReadIcon, ReplyAllIcon, ReplyIcon, RoleIcon, StarFilledIcon, StarIcon, TagIcon, TrashIcon, UnreadIcon } from './Icons';
import { forwardAsAttachments, startReply } from '../lib/compose';
import { openContextMenu, type MenuItem } from './ContextMenu';
import { printMessage } from './BodyMenu';
import { phone } from '../lib/phone';
import { t } from '../locales';

// ------------------------------------------------------------- popover placement

/** Fixed position for a popover anchored under `anchor` (right edges aligned), flipped up near the bottom. */
export function placeNear(anchor: HTMLElement, w: number, h: number) {
  const r = anchor.getBoundingClientRect();
  const below = window.innerHeight - r.bottom - 8;
  const up = below < h && r.top - 8 > below;
  const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
  return { left, top: up ? Math.max(8, r.top - 6 - h) : r.bottom + 6, up };
}

/** Close on outside mousedown / a scroll that moves the anchor / resize while mounted. A press on
 *  the anchor is left to it, as the button that opened it closes it too; but not on a message
 *  (a list row, a chat's bubble), whose right-click menu opened it by it: that's outside. */
export function useDismiss(el: () => HTMLElement | undefined, anchor: HTMLElement, close: () => void, reposition: () => void) {
  onMount(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (el()?.contains(t) || (anchor.contains(t) && !anchor.matches('.row, .chat-bubble'))) return;
      if ((t as Element).closest?.('.modal-backdrop')) return;
      close();
    };
    // Only a scroll that carries the anchor away (the page, or a pane it's in): others (the
    // reader going back to the top as a message opens, a list keeping its row in view) leave
    // it where it was, and closing then would take the popup away from under the pointer.
    const onScroll = (e: Event) => {
      const t = e.target as Node;
      if (el()?.contains(t)) return;
      if (t === document || t.contains?.(anchor)) close();
    };
    // Clicks in an email body happen inside its iframe and never reach this document; the
    // window losing focus to the iframe (or another app) is the signal instead.
    const onBlur = () => close();
    // Esc anywhere. The popup's own keydown handler stops propagation when focus is inside it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.modal-backdrop')) close();
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', reposition);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKey);
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKey);
    });
  });
}

// ------------------------------------------------------------- confirm dialog

const [confirmReq, setConfirmReq] = createSignal<{ text: string; ok: string; cancel: string; resolve: (v: boolean) => void } | null>(null);
/** Moving to another account's folder (#107) out of a Gmail account: there it leaves every
 *  label, to Trash, as Gmail's own Delete does, so that's asked first. True: go ahead. */
export async function confirmMoveOut(fromAccountId: number, dest: Folder): Promise<boolean> {
  const from = accounts()?.find((a) => a.id === fromAccountId);
  if (!from || dest.accountId === fromAccountId || from.provider !== 'gmail') return true;
  return confirmDialog(t('actions.picker.gmailOut', { account: accountName(from) }), t('actions.picker.moveOut'));
}

export function confirmDialog(text: string, ok: string, cancel = t('common.cancel')): Promise<boolean> {
  return new Promise((resolve) => setConfirmReq({ text, ok, cancel, resolve }));
}
export function ConfirmHost() {
  const done = (v: boolean) => {
    const r = confirmReq();
    setConfirmReq(null);
    r?.resolve(v);
  };
  return (
    <Show when={confirmReq()}>
      {(r) => (
        <Modal
          label={r().text}
          role="alertdialog"
          class="confirm"
          backdropClass="confirm-backdrop"
          onClose={() => done(false)}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <p class="confirm-text">{r().text}</p>
          <div class="form-actions">
            <button class="btn secondary" onClick={() => done(false)}>
              {r().cancel}
            </button>
            <button class="btn danger" ref={(el) => queueMicrotask(() => el.focus())} onClick={() => done(true)}>
              {r().ok}
            </button>
          </div>
        </Modal>
      )}
    </Show>
  );
}

// ------------------------------------------------------------- name prompt

/** Ask for a name (a new folder's): `submit` does the work and returns why it couldn't (shown
 *  in the dialog, which stays open to fix it) or null when done. */
export interface PromptReq {
  title: string;
  text?: string;
  label: string;
  ok: string;
  /** What the field starts with (selected, to type over). */
  value?: string;
  /** It may be left empty, which means this (shown in the empty field). */
  whenEmpty?: string;
  submit: (value: string) => Promise<string | null>;
}
const [promptReq, setPromptReq] = createSignal<PromptReq | null>(null);
export function promptDialog(req: PromptReq): void {
  setPromptReq(req);
}
export function PromptHost() {
  const [value, setValue] = createSignal('');
  createEffect(() => setValue(promptReq()?.value ?? ''));
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const ready = () => promptReq()?.whenEmpty != null || !!value().trim();
  const close = () => {
    if (busy()) return;
    setPromptReq(null);
    setValue('');
    setError(null);
  };
  const submit = async (e: Event) => {
    e.preventDefault();
    const r = promptReq();
    if (!r || busy() || !ready()) return;
    setBusy(true);
    setError(null);
    const why = await r.submit(value()).catch((err) => String(err?.message ?? err));
    setBusy(false);
    if (why) setError(why);
    else close();
  };
  return (
    <Show when={promptReq()}>
      {(r) => (
        <Modal label={r().title} class="confirm prompt" backdropClass="confirm-backdrop" onClose={close} onKeyDown={(e) => e.stopPropagation()}>
          <h2 class="prompt-title">{r().title}</h2>
          <Show when={r().text}>
            <p class="confirm-text">{r().text}</p>
          </Show>
          <form class="form" onSubmit={submit} novalidate>
            <label class="field">
              <span class="field-label">{r().label}</span>
              <input
                type="text"
                spellcheck={false}
                placeholder={r().whenEmpty}
                value={value()}
                onInput={(e) => {
                  setValue(e.currentTarget.value);
                  setError(null);
                }}
                disabled={busy()}
                ref={(el) =>
                  queueMicrotask(() => {
                    el.focus();
                    el.select();
                  })
                }
              />
            </label>
            <Show when={error()}>
              <div class="form-error" role="alert">
                <span>{error()}</span>
              </div>
            </Show>
            <div class="form-actions">
              <button type="button" class="btn secondary" onClick={close} disabled={busy()}>
                {t('common.cancel')}
              </button>
              <button type="submit" class="btn primary" disabled={busy() || !ready()}>
                <Show when={busy()} fallback={r().ok}>
                  <span class="spinner small on-accent" /> {r().ok}
                </Show>
              </button>
            </div>
          </form>
        </Modal>
      )}
    </Show>
  );
}

// ------------------------------------------------------------- move picker

const ROLE_ORDER: Exclude<FolderRole, null>[] = ['inbox', 'flagged', 'important', 'sent', 'drafts', 'archive', 'all', 'junk', 'trash'];
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const isInbox = (f: Folder) => f.role === 'inbox' || (f.path.length === 1 && f.path[0]?.toUpperCase() === 'INBOX');
const folderLabel = (f: Folder) => (f.role || isInbox(f) ? f.displayName : f.path.join(' / '));

function moveTargets(accountId: number, excludeId: number | null): Folder[] {
  const list = (foldersByAccount[accountId] ?? []).filter((f) => f.selectable && f.id !== excludeId);
  const roleRank = (f: Folder) => (isInbox(f) ? 0 : f.role ? ROLE_ORDER.indexOf(f.role) : 99);
  return [...list].sort((a, b) => roleRank(a) - roleRank(b) || collator.compare(folderLabel(a), folderLabel(b)));
}

const PICK_W = 280;
const PICK_H = 340;

/** Folders a sender's mail being there says nothing about (it's in them anyway, or there by
 *  accident): not put first in the Move list. */
const NOT_SUGGESTED = new Set(['all', 'sent', 'drafts', 'flagged', 'important', 'trash', 'junk', 'inbox']);

export function MovePicker(props: {
  accountId: number;
  /** null: none (picked search results from several folders) */
  excludeFolderId: number | null;
  /** the messages being moved: the folders their senders' other mail is in come first */
  messageIds?: number[];
  anchor: HTMLElement;
  /** Copy to… (#107): only the other accounts' folders */
  copy?: boolean;
  onPick: (f: Folder) => void;
  onClose: (refocus: boolean) => void;
}) {
  let el: HTMLDivElement | undefined;
  let input!: HTMLInputElement;
  const [q, setQ] = createSignal('');
  const [active, setActive] = createSignal(0);
  const [pos, setPos] = createSignal(placeNear(props.anchor, PICK_W, PICK_H));
  const reposition = () => setPos(placeNear(props.anchor, PICK_W, el?.offsetHeight || PICK_H));
  useDismiss(() => el, props.anchor, () => props.onClose(false), reposition);

  const [counts] = createResource(
    () => props.messageIds,
    (ids) => (ids.length ? api.senderFolders(ids).catch(() => []) : []),
  );
  /** Folders with mail from the sender, with how much: first, most first. */
  const suggested = createMemo(() => {
    const m = new Map<number, number>();
    for (const c of counts() ?? []) m.set(c.folderId, c.count);
    return m;
  });
  const fromSender = (f: Folder) => (NOT_SUGGESTED.has(f.role ?? '') || isInbox(f) ? 0 : (suggested().get(f.id) ?? 0));
  /** The other accounts (#107), in the sidebar's order: not those whose mail goes through
   *  Microsoft Graph, which takes only drafts. */
  const others = createMemo(() => {
    return (accounts() ?? []).filter((a) => a.id !== props.accountId && !a.mailGraph);
  });
  const all = createMemo(() => {
    const targets = props.copy ? [] : moveTargets(props.accountId, props.excludeFolderId);
    const n = (f: Folder) => (NOT_SUGGESTED.has(f.role ?? '') || isInbox(f) ? 0 : (suggested().get(f.id) ?? 0));
    const top = targets.filter((f) => n(f) > 0).sort((a, b) => n(b) - n(a));
    // Then each other account's folders, after its name.
    return [...top, ...targets.filter((f) => n(f) === 0), ...others().flatMap((a) => moveTargets(a.id, null))];
  });
  const otherName = (f: Folder) => {
    const a = f.accountId !== props.accountId ? others().find((x) => x.id === f.accountId) : undefined;
    return a ? accountName(a) : null;
  };
  const shown = createMemo(() => {
    const needle = q().trim().toLowerCase();
    if (!needle) return all();
    // Another account's folders also by its name.
    return all().filter((f) => folderLabel(f).toLowerCase().includes(needle) || (otherName(f) ?? '').toLowerCase().includes(needle));
  });
  /** Where another account's folders start (its name above the first). */
  const startsAccount = (i: number) => {
    const f = shown()[i]!;
    return f.accountId !== props.accountId && (i === 0 || shown()[i - 1]!.accountId !== f.accountId);
  };
  createEffect(() => {
    shown();
    setActive(0);
  });
  onMount(() => {
    reposition();
    queueMicrotask(() => {
      reposition();
      input.focus();
    });
  });
  const scrollActive = () => queueMicrotask(() => el?.querySelector('.mp-row.active')?.scrollIntoView({ block: 'nearest' }));

  return (
    <Portal>
      <div
        ref={el}
        class="move-picker"
        classList={{ up: pos().up }}
        role="dialog"
        aria-label={props.copy ? t('actions.picker.copyLabel') : t('actions.picker.label')}
        style={{ left: `${pos().left}px`, top: `${pos().top}px`, width: `${PICK_W}px`, 'max-height': `${PICK_H}px` }}
        onKeyDown={(e) => {
          e.stopPropagation();
          const n = shown().length;
          if (e.key === 'Escape') {
            e.preventDefault();
            props.onClose(true);
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (n) setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
            scrollActive();
          } else if (e.key === 'Enter') {
            e.preventDefault();
            const f = shown()[active()];
            if (f) props.onPick(f);
          }
        }}
      >
        <input
          ref={input}
          class="mp-filter"
          type="text"
          placeholder={props.copy ? t('actions.copy') : t('actions.move')}
          aria-label={t('actions.picker.filter')}
          spellcheck={false}
          autocomplete="off"
          value={q()}
          onInput={(e) => setQ(e.currentTarget.value)}
        />
        <div class="mp-list" role="listbox" aria-label={t('actions.picker.folders')}>
          <For each={shown()} fallback={<div class="mp-empty">{t('actions.picker.noMatch')}</div>}>
            {(f, i) => (
              <>
                <Show when={startsAccount(i())}>
                  <div class="mp-account" role="presentation">
                    {otherName(f)}
                  </div>
                </Show>
                <div
                  class="mp-row"
                  classList={{ active: active() === i() }}
                  role="option"
                  aria-selected={active() === i()}
                  aria-label={otherName(f) ? `${folderLabel(f)}, ${otherName(f)}` : undefined}
                  title={otherName(f) ? `${otherName(f)}: ${f.path.join(' / ')}` : f.path.join(' / ')}
                  onMouseMove={() => setActive(i())}
                  onClick={() => props.onPick(f)}
                >
                  <span class="mp-icon">
                    <RoleIcon role={f.role ?? (isInbox(f) ? 'inbox' : null)} size={14} />
                  </span>
                  <span class="mp-name">{folderLabel(f)}</span>
                  <Show when={fromSender(f) > 0}>
                    <span class="mp-count" title={t('actions.picker.fromSender', { count: fromSender(f) })}>
                      {fmtNum(fromSender(f))}
                    </span>
                  </Show>
                </div>
              </>
            )}
          </For>
        </div>
      </div>
    </Portal>
  );
}

// ------------------------------------------------------------- action bars

export interface ActionTarget {
  ids: number[];
  /** folder the messages are viewed in */
  folderId: number;
  anyUnread: boolean;
  /** message whose star the Star button toggles */
  starId: number | null;
  /** message Reply / Reply all / Forward start from (a conversation's newest) */
  replyId: number | null;
  starred: boolean;
  /** open the next older item when this removes what's being viewed */
  advance: boolean;
  /** tags of each viewed message (Tag menu ✓ / mixed state, 1–9 / 0) */
  tagSets: string[][];
  /** the latest snooze still to go off among them (Unix seconds), for the Snooze menu */
  snoozedUntil: number | null;
  /** several rows picked together: the list rows (message or conversation ids) an action
   *  that removes them takes out of the list */
  items?: number[];
  /** several: Star stars them all (else just `starId`) */
  starIds?: number[];
  /** several: Forward sends them along as attachments */
  forwardAll?: () => void;
  /** `replyId`'s subject and size, for Forward as attachment */
  replyMessage?: { subject: string; size: number };
  /** what Archive, Delete, Move and Spam take out of the folder, when not all of `ids`: a
   *  conversation's messages in the folder being viewed, not those only revealed there */
  removeIds?: number[];
  /** several search results: the folder each is in ([folder, ids]); actions go to each folder
   *  (`folderId` is one of them) */
  spread?: [number, number[]][];
  /** the band over a conversation: its buttons say what they act on (the conversation, or for
   *  Reply and Forward its latest message, from `replyFrom`) */
  conversation?: { replyFrom: string | null };
  /** a chat's bubble: Reply answers it in the chat's box, not in a compose window */
  onReply?: () => void;
}

/** The folders a target's messages are in: one, or a search's several. */
const foldersOf = (x: ActionTarget) => (x.spread ? x.spread.map(([f]) => f) : [x.folderId]);

function useActions(target: () => ActionTarget | null) {
  /** The role of the folder they're in (of all of them, if they're all alike). */
  const role = () => {
    const x = target();
    if (!x) return null;
    const roles = new Set(foldersOf(x).map((f) => folderById(f)?.role ?? null));
    return roles.size === 1 ? [...roles][0]! : null;
  };
  const inTrash = () => role() === 'trash' || role() === 'junk';
  const inSpam = () => role() === 'junk';
  /** Tags and snooze need a server that keeps keywords of our own (not Outlook's). */
  const canKeywords = () => {
    const x = target();
    return !!x && foldersOf(x).every((f) => keywordsOk(f));
  };
  /** A Microsoft account without Graph on this computer: tags and snooze offer to turn it on. */
  const missingGraph = () => {
    const x = target();
    return x && !canKeywords() ? graphMissing(foldersOf(x)) : undefined;
  };
  /** Tags and snooze can be used, or offered (turned on, then used). */
  const keywordsReachable = () => canKeywords() || !!missingGraph();
  const noKeywords = () => {
    const a = missingGraph();
    if (a) offerGraph(a, 'needed');
    else showToast({ kind: 'error', text: t('actions.noKeywords') });
  };
  /** Snooze brings mail back to the Inbox; deleted or spam isn't (and isn't woken: see the
   *  core's `snoozed_due`), so it isn't offered for any of it. */
  const deletedOrSpam = () => {
    const x = target();
    return !!x && foldersOf(x).some((f) => ['trash', 'junk'].includes(folderById(f)?.role ?? ''));
  };
  const canSnooze = () => keywordsReachable() && !deletedOrSpam();
  const snoozeOff = () => (deletedOrSpam() ? t('actions.noSnoozeDeleted') : t('actions.noKeywords'));
  const [picker, setPicker] = createSignal<HTMLElement | null>(null);
  /** The picker is Copy to…'s (#107), not Move to…'s. */
  const [copying, setCopying] = createSignal(false);
  const [snoozeMenu, setSnoozeMenu] = createSignal<HTMLElement | null>(null);
  /** Copy to… is offered: there's another account to copy to (not one whose mail goes through
   *  Microsoft Graph). */
  const canCopy = () => {
    const f = folderById(target()?.folderId ?? -1);
    return !!f && (accounts() ?? []).some((a) => a.id !== f.accountId && !a.mailGraph);
  };

  async function command(c: BarCommand, anchor?: HTMLElement) {
    const x = target();
    if (!x || x.ids.length === 0) return;
    const base = { ids: x.ids, folderId: x.folderId, advance: x.advance, items: x.items, spread: x.spread };
    /** for what takes the messages out of the folder */
    const out = { ...base, ids: x.removeIds ?? x.ids };
    switch (c) {
      case 'archive':
        return runAction({ kind: 'archive' }, out);
      case 'delete':
        if (!inTrash() && x.items && out.ids.length > 1) {
          // Several picked together: say how many first.
          const n = out.ids.length;
          if (!(await confirmDialog(t('actions.deleteSeveral', { count: n }), t('actions.deleteSeveralButton', { count: n })))) return;
        }
        if (inTrash()) {
          const n = out.ids.length;
          const ok = await confirmDialog(t('actions.deleteForeverConfirm', { count: n }), t('actions.deleteForever'));
          if (ok) return runAction({ kind: 'deleteForever' }, out);
          return;
        }
        return runAction({ kind: 'trash' }, out);
      case 'spam':
        return runAction({ kind: inSpam() ? 'notSpam' : 'spam' }, out);
      case 'unread':
        return runAction({ kind: x.anyUnread ? 'read' : 'unread' }, { ...base, advance: false });
      case 'star':
        if (x.starIds) return runAction({ kind: x.starred ? 'unflag' : 'flag' }, { ids: x.starIds, folderId: x.folderId, advance: false, spread: x.spread });
        if (x.starId == null) return;
        return runAction({ kind: x.starred ? 'unflag' : 'flag' }, { ids: [x.starId], folderId: x.folderId, advance: false });
      case 'move':
      case 'copy':
        if (new Set(foldersOf(x).map((f) => folderById(f)?.accountId)).size > 1) {
          showToast({ kind: 'error', text: c === 'copy' ? t('actions.copySeveralAccounts') : t('actions.severalAccounts') });
          return;
        }
        // The trigger toggles: a second press closes it (one of the other kind takes its place).
        if (anchor) setPicker(picker() && copying() === (c === 'copy') ? null : anchor);
        setCopying(c === 'copy');
        return;
      case 'tag-menu':
        if (!canKeywords()) return noKeywords();
        if (anchor) setTagMenu(tagMenu() ? null : anchor);
        return;
      case 'tag-clear':
        if (!canKeywords()) return noKeywords();
        return clearTags();
      case 'snooze':
        if (deletedOrSpam()) return showToast({ kind: 'error', text: t('actions.noSnoozeDeleted') });
        if (!canKeywords()) return noKeywords();
        if (anchor) setSnoozeMenu(snoozeMenu() ? null : anchor);
        return;
      case 'reply':
      case 'replyAll':
      case 'forward':
        if (c === 'forward' && x.forwardAll) return x.forwardAll();
        if (c === 'reply' && x.onReply) return x.onReply();
        if (x.replyId != null) return startReply(x.replyId, c);
        return;
      case 'forwardAttachment': {
        // The message whole (an .eml), with all its headers, as several are.
        if (x.forwardAll) return x.forwardAll();
        const accountId = folderById(x.folderId)?.accountId;
        if (x.replyId == null || accountId == null) return;
        return forwardAsAttachments(accountId, [{ id: x.replyId, subject: x.replyMessage?.subject ?? '', size: x.replyMessage?.size ?? 0 }]);
      }
      default: {
        // tag-N: toggle the Nth defined tag
        if (!canKeywords()) return noKeywords();
        const t = definedTags()[Number(c.slice(4)) - 1];
        if (t) toggleTag(t.keyword, !x.tagSets.every((s) => s.includes(t.keyword)));
        return;
      }
    }
  }
  const [tagMenu, setTagMenu] = createSignal<HTMLElement | null>(null);
  /** Read/star-like: applied at once, no undo toast. Only sends ids that change. */
  function toggleTag(keyword: string, on: boolean) {
    const x = target();
    if (!x) return;
    const ids = x.ids.filter((_, i) => (x.tagSets[i]?.includes(keyword) ?? false) !== on);
    if (ids.length) void runAction({ kind: 'tag', keyword, on }, { ids, folderId: x.folderId, advance: false, spread: x.spread });
  }
  function clearTags() {
    const x = target();
    if (!x) return;
    const all = new Set(x.tagSets.flat());
    for (const k of all) toggleTag(k, false);
  }
  const tagMenuEl = () => {
    const a = tagMenu();
    const x = target();
    if (!a || !x) return null;
    return (
      <TagMenu
        anchor={a}
        tagSets={x.tagSets}
        onToggle={toggleTag}
        onClear={() => {
          clearTags();
          setTagMenu(null);
        }}
        onClose={(refocus) => {
          setTagMenu(null);
          if (refocus) a.focus();
        }}
      />
    );
  };
  const snoozeMenuEl = () => {
    const a = snoozeMenu();
    const x = target();
    if (!a || !x) return null;
    // Nothing moves: the messages stay where they are (and on screen).
    const base = { ids: x.ids, folderId: x.folderId, advance: false, spread: x.spread };
    return (
      <SnoozeMenu
        anchor={a}
        snoozedUntil={x.snoozedUntil}
        onClose={(refocus) => {
          setSnoozeMenu(null);
          if (refocus) a.focus();
        }}
        onPick={(until) => {
          setSnoozeMenu(null);
          void runAction({ kind: 'snooze', until }, base);
        }}
        onUnsnooze={() => {
          setSnoozeMenu(null);
          void runAction({ kind: 'unsnooze' }, base);
        }}
      />
    );
  };
  /** Which messages the picker is for: it's made again only when these change, not when one
   *  of them does (read as its body comes, starred), which would empty what's typed. */
  const pickingFor = createMemo(() => {
    const x = target();
    return x ? `${x.folderId}:${(x.removeIds ?? x.ids).join(',')}` : '';
  });
  const pickerEl = () => {
    const a = picker();
    pickingFor();
    const x = untrack(target);
    const f = x ? folderById(x.folderId) : undefined;
    if (!a || !x || !f) return null;
    return (
      <MovePicker
        messageIds={x.removeIds ?? x.ids}
        accountId={f.accountId}
        excludeFolderId={x.spread && x.spread.length > 1 ? null : x.folderId}
        anchor={a}
        copy={copying()}
        onClose={(refocus) => {
          setPicker(null);
          if (refocus) a.focus();
        }}
        onPick={(dest) => {
          setPicker(null);
          // As the messages are now (the same ones: see `pickingFor`).
          const y = target() ?? x;
          // Nothing leaves here: no question, and the rows stay.
          if (copying()) return void runCopy(dest.id, { ids: y.removeIds ?? y.ids, folderId: y.folderId, spread: y.spread });
          void confirmMoveOut(f.accountId, dest).then((yes) => {
            if (yes) void runAction({ kind: 'move', targetFolderId: dest.id }, { ids: y.removeIds ?? y.ids, folderId: y.folderId, advance: y.advance, items: y.items, spread: y.spread });
          });
        }}
      />
    );
  };
  /** Move to…, Tag… and Snooze… closed, as when a list row's menu opens (from the keyboard too). */
  const closePickers = () => {
    setPicker(null);
    setTagMenu(null);
    setSnoozeMenu(null);
  };
  return { command, inTrash, inSpam, canKeywords, keywordsReachable, missingGraph, canSnooze, canCopy, snoozeOff, pickerEl, tagMenuEl, snoozeMenuEl, toggleTag, closePickers };
}

function Btn(props: {
  label: string;
  key?: string;
  /** more for the tooltip, on a line of its own */
  tip?: string;
  onClick: (el: HTMLButtonElement, e: MouseEvent) => void;
  children: any;
  ref?: (el: HTMLButtonElement) => void;
  danger?: boolean;
  disabled?: boolean;
}) {
  let el!: HTMLButtonElement;
  return (
    <button
      ref={(e) => {
        el = e;
        props.ref?.(e);
      }}
      class="act-btn"
      classList={{ danger: !!props.danger }}
      disabled={props.disabled}
      aria-label={props.label}
      title={(props.key ? `${props.label} (${props.key})` : props.label) + (props.tip ? `\n${props.tip}` : '')}
      onClick={(e) => {
        e.stopPropagation();
        props.onClick(el, e);
      }}
    >
      {props.children}
    </button>
  );
}

/** Reader header actions (fixed slot on the band's info row). Drives the keyboard shortcuts. */
export function HeaderActions(props: { target: ActionTarget | null }) {
  const a = useActions(() => props.target);
  let moveBtn!: HTMLButtonElement;
  let tagBtn!: HTMLButtonElement;
  let snoozeBtn!: HTMLButtonElement;
  const handler = (c: BarCommand) => void a.command(c, c === 'tag-menu' ? tagBtn : c === 'snooze' ? snoozeBtn : moveBtn);
  setHeaderHandler(handler);
  onCleanup(() => clearHeaderHandler(handler));
  const x = () => props.target;
  /** Over a conversation: what a button acts on, said in its tooltip. */
  const conv = () => x()?.conversation;
  const latest = (plain: string, from: (name: string) => string) => {
    const c = conv();
    if (!c) return plain;
    return c.replyFrom ? from(c.replyFrom) : t('actions.noMessage', { action: plain });
  };
  const whole = (plain: string, conversation: string) => (conv() ? conversation : plain);
  return (
    <div class="act-bar" role="toolbar" aria-label={t('actions.toolbar')} classList={{ off: !x() }}>
      <Show when={!x()?.forwardAll}>
        <Btn label={latest(t('actions.reply'), (name) => t('actions.replyLatest', { name }))} key={hint('reply')} onClick={() => void a.command('reply')}>
          <ReplyIcon />
        </Btn>
        <Btn label={latest(t('actions.replyAll'), (name) => t('actions.replyAllLatest', { name }))} key={hint('reply-all')} onClick={() => void a.command('replyAll')}>
          <ReplyAllIcon />
        </Btn>
      </Show>
      {/* ⇧-click: Forward as attachment (on several, Forward is that already). */}
      <Btn
        label={x()?.forwardAll ? t('actions.forwardAttachments') : latest(t('actions.forward'), (name) => t('actions.forwardLatest', { name }))}
        key={hint('forward')}
        tip={
          x()?.forwardAll
            ? undefined
            : t('actions.shiftForAttachment', { shift: label('Shift').join('') }) + (hint('forward-attachment') ? ` (${hint('forward-attachment')})` : '')
        }
        onClick={(_, e) => void a.command(e.shiftKey ? 'forwardAttachment' : 'forward')}
      >
        <ForwardIcon />
      </Btn>
      <span class="act-sep" />
      <Btn label={whole(t('actions.archive'), t('actions.archiveConversation'))} key={hint('archive')} onClick={() => void a.command('archive')}>
        <ArchiveIcon />
      </Btn>
      <Show
        when={a.inTrash()}
        fallback={
          <Btn label={whole(t('actions.delete'), t('actions.deleteConversation'))} key={hint('delete')} onClick={() => void a.command('delete')}>
            <TrashIcon />
          </Btn>
        }
      >
        <Btn label={whole(t('actions.deleteForever'), t('actions.deleteConversationForever'))} key={hint('delete')} danger onClick={() => void a.command('delete')}>
          <DeleteForeverIcon />
        </Btn>
      </Show>
      <Btn label={whole(t('actions.move'), t('actions.moveConversation'))} key={hint('move')} ref={(e) => (moveBtn = e)} onClick={(el) => void a.command('move', el)}>
        <MoveIcon />
      </Btn>
      <Show
        when={a.inSpam()}
        fallback={
          <Btn label={whole(t('actions.spam'), t('actions.spamConversation'))} key={hint('spam')} onClick={() => void a.command('spam')}>
            <JunkIcon />
          </Btn>
        }
      >
        <Btn label={whole(t('actions.notSpam'), t('actions.notSpamConversation'))} key={hint('spam')} onClick={() => void a.command('spam')}>
          <InboxIcon />
        </Btn>
      </Show>
      <Btn label={x()?.anyUnread ? t('actions.markRead') : t('actions.markUnread')} key={hint('unread')} onClick={() => void a.command('unread')}>
        <Show when={x()?.anyUnread} fallback={<UnreadIcon />}>
          <ReadIcon />
        </Show>
      </Btn>
      <Btn label={x()?.starred ? t('actions.unstar') : t('actions.star')} key={hint('star')} onClick={() => void a.command('star')}>
        <Show when={x()?.starred} fallback={<StarIcon />}>
          <StarFilledIcon class="icon starred" />
        </Show>
      </Btn>
      {/* Off (not hidden) where the server can't keep the time, and for deleted mail or spam; a
          Microsoft account that could keep it offers to (GraphOffer). */}
      <Btn
        label={
          !x() || (a.canSnooze() && a.canKeywords())
            ? t('actions.snooze')
            : a.canSnooze()
              ? t('actions.snoozeOff', { why: t('actions.graphOff') })
              : t('actions.snoozeOff', { why: a.snoozeOff() })
        }
        key={!x() || a.canSnooze() ? hint('snooze') : undefined}
        disabled={!!x() && !a.canSnooze()}
        ref={(e) => (snoozeBtn = e)}
        onClick={(el) => void a.command('snooze', el)}
      >
        <ClockIcon />
      </Btn>
      <Btn
        label={a.canKeywords() ? t('actions.tag') : a.keywordsReachable() ? t('actions.tagsOff', { why: t('actions.graphOff') }) : t('actions.tagsOff', { why: t('actions.noKeywords') })}
        key={a.keywordsReachable() ? `${hint('tag-n')}, ${hint('tag-clear')}` : undefined}
        disabled={!!x() && !a.keywordsReachable()}
        ref={(e) => (tagBtn = e)}
        onClick={(el) => void a.command('tag-menu', el)}
      >
        <TagIcon />
      </Btn>
      {a.pickerEl()}
      {a.tagMenuEl()}
      {a.snoozeMenuEl()}
    </div>
  );
}

/** Per-message actions on an expanded conversation card (shown on header hover/focus). */
export function CardActions(props: { target: ActionTarget }) {
  const a = useActions(() => props.target);
  const [menu, setMenu] = createSignal<HTMLElement | null>(null);
  let moreBtn!: HTMLButtonElement;
  return (
    <span class="card-acts" onClick={(e) => e.stopPropagation()}>
      <Btn label={t('actions.reply')} onClick={() => void a.command('reply')}>
        <ReplyIcon size={14} />
      </Btn>
      <Btn label={t('actions.archive')} onClick={() => void a.command('archive')}>
        <ArchiveIcon size={14} />
      </Btn>
      <Btn label={a.inTrash() ? t('actions.deleteForever') : t('actions.delete')} danger={a.inTrash()} onClick={() => void a.command('delete')}>
        <Show when={a.inTrash()} fallback={<TrashIcon size={14} />}>
          <DeleteForeverIcon size={14} />
        </Show>
      </Btn>
      <Btn label={t('actions.more')} ref={(e) => (moreBtn = e)} onClick={(el) => setMenu(menu() ? null : el)}>
        <MoreIcon size={14} />
      </Btn>
      <Show when={menu()}>
        {(anchor) => (
          <CardMenu
            anchor={anchor()}
            target={props.target}
            inSpam={a.inSpam()}
            canKeywords={a.keywordsReachable()}
            canSnooze={a.canSnooze()}
            canCopy={a.canCopy()}
            onClose={(refocus) => {
              setMenu(null);
              if (refocus) moreBtn.focus();
            }}
            onCommand={(c) => {
              setMenu(null);
              void a.command(c, moreBtn);
            }}
          />
        )}
      </Show>
      {a.pickerEl()}
      {a.tagMenuEl()}
      {a.snoozeMenuEl()}
    </span>
  );
}

const MENU_W = 190;
function CardMenu(props: {
  anchor: HTMLElement;
  target: ActionTarget;
  inSpam: boolean;
  canKeywords: boolean;
  canSnooze: boolean;
  canCopy: boolean;
  onClose: (refocus: boolean) => void;
  onCommand: (c: BarCommand) => void;
}) {
  let el: HTMLDivElement | undefined;
  const [pos, setPos] = createSignal(placeNear(props.anchor, MENU_W, 140));
  const reposition = () => setPos(placeNear(props.anchor, MENU_W, el?.offsetHeight || 140));
  useDismiss(() => el, props.anchor, () => props.onClose(false), reposition);
  onMount(() =>
    queueMicrotask(() => {
      reposition();
      el?.querySelector<HTMLElement>('.vm-item')?.focus();
    }),
  );
  const all: [BarCommand, () => string][] = [
    ['replyAll', () => t('actions.replyAll')],
    ['forward', () => t('actions.forward')],
    ['forwardAttachment', () => t('actions.forwardAttachment')],
    ['move', () => t('actions.move')],
    ['copy', () => t('actions.copy')],
    ['tag-menu', () => t('actions.tagMenu')],
    ['snooze', () => t('actions.snoozeMenu')],
    ['spam', () => (props.inSpam ? t('actions.notSpam') : t('actions.spam'))],
    ['unread', () => (props.target.anyUnread ? t('actions.markRead') : t('actions.markUnread'))],
    ['star', () => (props.target.starred ? t('actions.unstar') : t('actions.star'))],
  ];
  // Tags only where the server keeps them; snooze also not for deleted mail or spam; Copy to…
  // only with another account to copy to.
  const items = all.filter(([c]) => (c === 'snooze' ? props.canSnooze : c === 'copy' ? props.canCopy : c !== 'tag-menu' || props.canKeywords));
  return (
    <Portal>
      <div
        ref={el}
        class="view-menu card-menu"
        role="menu"
        style={{ left: `${pos().left}px`, top: `${pos().top}px`, right: 'auto', width: `${MENU_W}px` }}
        onKeyDown={(e) => {
          e.stopPropagation();
          const list = [...(el?.querySelectorAll<HTMLElement>('.vm-item') ?? [])];
          const i = list.indexOf(document.activeElement as HTMLElement);
          if (e.key === 'Escape') {
            e.preventDefault();
            props.onClose(true);
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
          }
        }}
      >
        <For each={items}>
          {([c, label]) => (
            <button role="menuitem" class="vm-item" onClick={() => props.onCommand(c)}>
              <span class="vm-label">{label()}</span>
            </button>
          )}
        </For>
        {/* This message alone (Ctrl/⌘+P prints the conversation). Not on a phone: it opens a window. */}
        <Show when={!phone()}>
          <button
            role="menuitem"
            class="vm-item"
            onClick={() => {
              props.onClose(true);
              printMessage(props.target.ids[0]);
            }}
          >
            <span class="vm-label">{t('messageMenu.print')}</span>
          </button>
        </Show>
      </div>
    </Portal>
  );
}

// ------------------------------------------------------------- a list row's menu

/** Right-click on a list row: the action bar's buttons as a menu, for that row, or
 *  for all the rows picked with it. The row needn't be the one open, and nothing else opens:
 *  what's chosen goes to the row, and Move to…, Tag… and Snooze… open by it. `pickers()` goes
 *  in the list, for those three. */
export function useRowMenu() {
  const [target, setTarget] = createSignal<ActionTarget | null>(null);
  let row!: HTMLElement;
  const a = useActions(target);
  /** `more`: the row's own items (Copy message ID, Show source), after a line. `x` is what the
   *  menu shows; `ready`, when given, what's chosen acts on, once it's in (null: nothing).
   *  `opts.first`: the caller's own items over the rest (a chat bubble's Reply, React, Copy);
   *  `opts.leave`: commands not offered; `opts.noKeys`: without the keys (they act on the open
   *  one, which, in a chat, isn't the bubble). */
  function open(e: MouseEvent, el: HTMLElement, x: ActionTarget, more: MenuItem[], ready?: Promise<ActionTarget | null>, opts: { first?: MenuItem[]; leave?: BarCommand[]; noKeys?: boolean } = {}) {
    a.closePickers();
    setTarget(x);
    row = el;
    // Settled at once, so a failure is said only if something is chosen.
    const acting = ready?.then(
      (t) => ({ t }),
      (err: unknown) => ({ err }),
    );
    const run = (c: BarCommand) => async () => {
      if (acting) {
        const r = await acting;
        if ('err' in r) return showToast({ kind: 'error', text: errorMessage(r.err) });
        if (!r.t) return;
        setTarget(r.t);
      }
      await a.command(c, row);
    };
    const several = !!x.forwardAll;
    const noReply = x.replyId == null;
    // Each with its key at the right, as the bar's tooltips have them (the keys act on the open one).
    const KEY: Partial<Record<BarCommand, string>> = { replyAll: 'reply-all', forwardAttachment: 'forward-attachment' };
    const it = (label: string, c: BarCommand, more: Partial<MenuItem> = {}): MenuItem & { c: BarCommand } => ({ label, key: opts.noKeys ? undefined : menuKey(KEY[c] ?? c), run: run(c), ...more, c });
    const bar: (MenuItem & { c: BarCommand })[] = [
      ...(several
        ? []
        : [
            it(t('actions.reply'), 'reply', { disabled: noReply }),
            it(t('actions.replyAll'), 'replyAll', { disabled: noReply }),
            it(t('actions.forward'), 'forward', { disabled: noReply }),
          ]),
      it(several ? t('actions.forwardAttachments') : t('actions.forwardAttachment'), 'forwardAttachment', { disabled: !several && noReply }),
      it(t('actions.archive'), 'archive', { separatorBefore: true }),
      it(a.inTrash() ? t('actions.deleteForever') : t('actions.delete'), 'delete'),
      it(t('actions.move'), 'move'),
      ...(a.canCopy() ? [it(t('actions.copy'), 'copy', { key: undefined })] : []),
      it(a.inSpam() ? t('actions.notSpam') : t('actions.spam'), 'spam'),
      it(x.anyUnread ? t('actions.markRead') : t('actions.markUnread'), 'unread', { separatorBefore: true }),
      it(x.starred ? t('actions.unstar') : t('actions.star'), 'star'),
      // Off where the bar's are (tags and snooze times kept on the server, no snoozing deleted mail).
      it(t('actions.snoozeMenu'), 'snooze', { disabled: !a.canSnooze() }),
      it(t('actions.tagMenu'), 'tag-menu', { disabled: !a.keywordsReachable() }),
    ];
    // Those left out: a line that was over one goes over the next.
    const items: MenuItem[] = [];
    let line = false;
    for (const { c, ...m } of bar) {
      line ||= !!m.separatorBefore;
      if (opts.leave?.includes(c)) continue;
      items.push({ ...m, separatorBefore: line && items.length > 0 });
      line = false;
    }
    const first = opts.first ?? [];
    if (first.length && items.length) items[0] = { ...items[0]!, separatorBefore: true };
    items.unshift(...first);
    if (more.length) items.push({ ...more[0]!, separatorBefore: true }, ...more.slice(1));
    openContextMenu(e, items);
  }
  const pickers = () => (
    <>
      {a.pickerEl()}
      {a.tagMenuEl()}
      {a.snoozeMenuEl()}
    </>
  );
  return { open, pickers };
}
