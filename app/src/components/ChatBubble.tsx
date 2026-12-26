import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js';
import { api, type Attachment, type FolderRole, type MessageSummary } from '../api';
import { createMessageBody } from '../lib/body';
import { longDate, timeOfDay } from '../lib/format';
import { readChangeCount } from '../state';
import { UnsentActions } from './Unsent';
import { t } from '../locales';
import { ChevronIcon, MoreIcon, ReplyIcon, RoleIcon, SmileIcon } from './Icons';
import type { ActionTarget, useRowMenu } from './Actions';
import type { BarCommand } from '../lib/actions';
import type { Shown } from '../lib/chatTexts';
import { messageItems, pointItems } from './BodyMenu';
import { openContextMenu, type MenuItem } from './ContextMenu';
import { Avatar, AttachmentChips } from './Reader';
import { SendState } from './MessageList';
import { BubbleText, FormattedText, textOf } from './ChatText';

// A chat's messages (#131): each as a bubble, and those that aren't one read all the same.

/** Not on a bubble's menu (see `openMenu`). */
const LEFT_OUT: BarCommand[] = ['reply', 'replyAll', 'forwardAttachment', 'move', 'copy', 'spam', 'snooze', 'tag-menu'];

/** The folder a message is in, named as the cards' rows name it. */
export type Where = { name: string; role: FolderRole | null };

/** A message not shown as a bubble (a reaction, or one that may be): its body fetched and its
 *  text read all the same; read once it's in, as its badge is then in sight. */
export function Unseen(props: { m: MessageSummary; onText: (full: string) => void; /** not in sight at all */ unseen?: boolean }) {
  const body = createMessageBody(props.m.id);
  const readAt = readChangeCount();
  let marked = false;
  createEffect(() => {
    const s = body.shown();
    if (!s) return;
    props.onText(textOf(s.d));
    if (marked || props.unseen) return;
    marked = true;
    if (untrack(() => props.m.unread) && readChangeCount() === readAt) api.setRead(props.m.id, true).catch(() => {});
  });
  return null;
}

/** One message as a bubble: theirs on the left (with an avatar at the end of their group, and
 *  their name over it when more than one other person writes), the user's own on the right. */
export function Bubble(props: {
  m: MessageSummary;
  mine: boolean;
  first: boolean;
  last: boolean;
  group: boolean;
  shown: Shown | undefined;
  /** Being sent, its copy not in yet: its files (it has no body to read). */
  pending?: Attachment[];
  where: Where | null;
  actions: ActionTarget;
  /** Its menu is opened (an action may follow): its bubble is kept in place. */
  onAct: (bubble: HTMLElement) => void;
  /** The chat's menu for a bubble (its ⋯, or right-click). */
  menu: ReturnType<typeof useRowMenu>;
  /** Reply on its menu: what to answer (the part selected in it, else all it shows). */
  onReply: (text: string) => void;
  /** It came in while the chat is open: it slides in. */
  cameIn: boolean;
  /** Reactions to it (#131): each message and its emoji; and whether they're shown as messages
   *  too (their badge clicked). */
  reactions: { m: MessageSummary; emoji: string }[];
  revealed: boolean;
  onReactions: (badge: HTMLElement) => void;
  isMine: (m: MessageSummary) => boolean;
  /** React on its menu, where reactions belong: the row of emoji goes over `bubble`. */
  onReact?: (bubble: HTMLElement) => void;
  onText: (full: string) => void;
  /** It's being sent and can still be taken back: Undo beside "Sending…". */
  undo?: () => void;
  /** Its server refused it while the chat is open: why, Send again, and Edit, which takes it
   *  back into the box. (Refused before: `UnsentActions`.) */
  failed?: { message: string; again: () => void; edit: () => void };
  /** The user's reaction to it is being sent: Undo beside its reactions. */
  undoReact?: () => void;
  /** Edited (#149): its earlier versions, oldest first (it shows the newest), a click on
   *  "edited" away. */
  edited?: { text: string; date: number }[];
  /** Edit on its menu: the user's own (#149). */
  onEdit?: () => void;
  /** Its edit is being sent: Undo beside "edited". */
  undoEdit?: () => void;
}) {
  const id = props.m.id;
  const body = props.pending ? null : createMessageBody(id);
  const [whole, setWhole] = createSignal(false);
  const [versions, setVersions] = createSignal(false);
  createEffect(() => {
    const s = body?.shown();
    if (s) props.onText(textOf(s.d));
  });
  // Read once it's shown (unless marked read or unread meanwhile, as a card does).
  const readAt = readChangeCount();
  let marked = false;
  createEffect(() => {
    if (marked || !props.shown) return;
    marked = true;
    if (untrack(() => props.m.unread) && readChangeCount() === readAt) api.setRead(id, true).catch(() => {});
  });
  const attachments = () => props.pending ?? body?.shown()?.d.attachments ?? [];
  /** Its reactions by emoji, in the order they came: who (the user as "You"). */
  const reactionGroups = createMemo(() => {
    const out: { emoji: string; names: string[]; own: boolean }[] = [];
    for (const { m: r, emoji } of [...props.reactions].sort((a, b) => a.m.date - b.m.date)) {
      const own = props.isMine(r);
      const name = own ? t('chat.you') : r.fromName || r.fromAddr;
      const g = out.find((x) => x.emoji === emoji);
      if (g) {
        if (!g.names.includes(name)) g.names.push(name);
        g.own ||= own;
      } else out.push({ emoji, names: [name], own });
    }
    return out;
  });

  let bubbleEl!: HTMLDivElement;
  /** Its text as shown (not its folder's mark); and what Reply answers: the part selected in it,
   *  else what its writer wrote (not what they quoted: one level, ownText), or the quote if
   *  that's all. */
  const texts = () => {
    const of = (skip: string[]) =>
      [...bubbleEl.children]
        .filter((c) => !skip.some((k) => c.classList.contains(k)))
        .map((c) => (c as HTMLElement).innerText)
        .join('\n')
        .trim();
    const shown = of(['chat-where', 'chat-edited', 'chat-versions']);
    const sel = document.getSelection();
    const part = sel && !sel.isCollapsed && bubbleEl.contains(sel.anchorNode) && bubbleEl.contains(sel.focusNode) ? sel.toString().trim() : '';
    return { shown, reply: part || of(['chat-where', 'chat-edited', 'chat-versions', 'chat-quote']) || shown };
  };
  /** Its menu, by its ⋯ or where it was right-clicked: Reply, React, Copy (and a link's or a
   *  picture's items there), then what's done to one message, as a row's menu has them: Forward,
   *  Archive, Delete, read/unread and Star, then Show source. Short, so it opens where it was
   *  clicked, near the window's bottom too. Not what's done to the whole conversation (Move,
   *  Spam, Snooze, Tag: the header's), Reply all (the chat's Reply goes to everyone in it) or
   *  Forward as attachment; nor Archive on the user's own, where in Gmail archiving one only in
   *  Sent does nothing. Their keys aren't shown: in a chat they act on the conversation. */
  function openMenu(e: MouseEvent) {
    const { shown, reply } = texts();
    const point = pointItems(document, e.target, shown);
    // Still being sent: there's no message yet to act on.
    if (props.pending) return void (point.length && openContextMenu(e, point));
    const first: MenuItem[] = [];
    if (reply) first.push({ label: t('chat.reply'), run: () => props.onReply(reply) });
    const edit = props.onEdit;
    if (edit) first.push({ label: t('chat.edit'), run: edit });
    const react = props.onReact;
    if (react) first.push({ label: t('chat.react'), run: () => react(bubbleEl) });
    if (first.length && point.length) point[0] = { ...point[0]!, separatorBefore: true };
    props.onAct(bubbleEl);
    props.menu.open(e, bubbleEl, props.actions, messageItems(id), undefined, {
      first: [...first, ...point],
      leave: [...LEFT_OUT, ...(props.mine ? (['archive'] as const) : [])],
      noKeys: true,
    });
  }

  return (
    <div
      class="chat-row"
      classList={{ mine: props.mine, first: props.first, last: props.last, 'came-in': props.cameIn, sending: !!props.m.sending, pending: !!props.pending }}
      data-mid={id}
    >
      <Show when={!props.mine}>
        <div class="chat-avatar" />
      </Show>
      <div class="chat-stack">
        <Show when={props.group && props.first && !props.mine}>
          <div class="chat-name">{props.m.fromName || props.m.fromAddr}</div>
        </Show>
        <div class="chat-line">
          {/* Theirs: the avatar, at the group's last bubble, tucked into its bottom corner (beside
              the bubble, not in it: not part of its text). */}
          <Show when={!props.mine && props.last}>
            <span class="chat-face" aria-hidden="true">
              <Avatar name={props.m.fromName} addr={props.m.fromAddr} vouched={props.m.fromVouched} size={28} />
            </span>
          </Show>
          <div
            class="chat-bubble"
            ref={bubbleEl}
            classList={{ loading: !props.shown, whole: whole() }}
            title={longDate(props.m.date)}
            onContextMenu={(e) => {
              // (A right-click is the ⋯ menu, where it was clicked.)
              e.preventDefault();
              openMenu(e);
            }}
          >
            <Show when={props.shown} fallback={<div class="chat-skel" aria-hidden="true" />}>
              {(s) => <BubbleText text={whole() ? s().full : s().text} />}
            </Show>
            {/* Edited (#149): marked so, always (the earlier text is still in everyone's mail);
                a click shows the earlier versions, under it. */}
            <Show when={props.edited || props.undoEdit}>
              <div class="chat-edited">
                <Show when={props.edited}>
                  <button
                    type="button"
                    class="chat-edited-mark"
                    aria-expanded={versions()}
                    title={versions() ? t('chat.hideVersions') : t('chat.showVersions')}
                    onClick={(e) => {
                      // It stays where it was on screen, the bubble growing or shrinking above it.
                      const btn = e.currentTarget;
                      const scroller = btn.closest<HTMLElement>('.chat-scroll');
                      const before = btn.getBoundingClientRect().top;
                      setVersions((v) => !v);
                      if (scroller) scroller.scrollTop += btn.getBoundingClientRect().top - before;
                    }}
                  >
                    {t('chat.edited')}
                  </button>
                </Show>
                <Show when={props.undoEdit}>
                  {(run) => (
                    <>
                      <Show when={props.edited}>
                        <span class="dot-sep">·</span>
                      </Show>
                      <button type="button" class="chat-undo" onClick={() => run()()}>
                        {t('common.undo')}
                      </button>
                    </>
                  )}
                </Show>
              </div>
            </Show>
            <Show when={versions() && props.edited}>
              {(v) => (
                <div class="chat-versions" aria-label={t('chat.versions')}>
                  <For each={[...v()].reverse()}>
                    {(x) => (
                      <div class="chat-version">
                        <time class="chat-version-time" dateTime={new Date(x.date * 1000).toISOString()} title={longDate(x.date)}>
                          {timeOfDay(x.date)}
                        </time>
                        <span class="chat-version-text">
                          <FormattedText text={x.text} />
                        </span>
                      </div>
                    )}
                  </For>
                </div>
              )}
            </Show>
            {/* Where it is, when not here: in the bubble, so a run stays one block. */}
            <Show when={props.where}>
              {(w) => (
                <div class="chat-where" title={t('chat.inFolder', { folder: w().name })}>
                  <RoleIcon role={w().role} size={12} />
                  {w().name}
                </div>
              )}
            </Show>
          </div>
          {/* What was left out (the quote, the signature): on hover, its room always kept. */}
          <button
            class="chat-more"
            classList={{ on: whole() }}
            disabled={!props.shown?.cut}
            aria-pressed={whole()}
            title={whole() ? t('chat.showLess') : t('chat.showAll')}
            aria-label={whole() ? t('chat.showLess') : t('chat.showAll')}
            onClick={(e) => {
              // The button stays where it was on screen, the message growing or shrinking around it.
              const btn = e.currentTarget;
              const scroller = btn.closest<HTMLElement>('.chat-scroll');
              const before = btn.getBoundingClientRect().top;
              setWhole((v) => !v);
              if (scroller) scroller.scrollTop += btn.getBoundingClientRect().top - before;
            }}
          >
            <ChevronIcon size={14} />
          </button>
          {/* On hover, beside it, over nothing: React, Reply and ⋯, the menu right-click opens too.
              Not while it's being sent. */}
          <Show when={!props.pending && !props.m.sending}>
            <span class="chat-acts">
              <span class="card-acts">
                <Show when={props.onReact}>
                  {(react) => (
                    <button type="button" class="act-btn" aria-label={t('chat.react')} title={t('chat.react')} onClick={() => react()(bubbleEl)}>
                      <SmileIcon size={14} />
                    </button>
                  )}
                </Show>
                {/* (Pressed, it leaves what's selected in the bubble selected: that's what it answers.) */}
                <button
                  type="button"
                  class="act-btn"
                  aria-label={t('chat.reply')}
                  title={t('chat.reply')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    const r = texts().reply;
                    if (r) props.onReply(r);
                  }}
                >
                  <ReplyIcon size={14} />
                </button>
                <button
                  type="button"
                  class="act-btn"
                  aria-label={t('actions.more')}
                  title={t('actions.more')}
                  aria-haspopup="menu"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu(new MouseEvent('contextmenu', { clientX: r.left, clientY: r.bottom + 2 }));
                  }}
                >
                  <MoreIcon size={14} />
                </button>
              </span>
            </span>
          </Show>
          {/* Its reactions: over its bottom outer corner, past its side, taking no room (one
              coming in moves nothing); an emoji each, how many when more than one, whose on
              hover, the user's own outlined. Clicked, they're shown as messages too. */}
          <Show when={reactionGroups().length > 0 || props.undoReact}>
            <div class="chat-reacts-at">
            <Show when={reactionGroups().length > 0}>
              <button
                type="button"
                class="chat-reacts"
                classList={{ on: props.revealed }}
                aria-pressed={props.revealed}
                aria-label={[...reactionGroups().map((g) => t('chat.reactedBy', { names: g.names.join(', '), emoji: g.emoji })), props.revealed ? t('chat.hideReactions') : t('chat.showReactions')].join('. ')}
                onClick={(e) => props.onReactions(e.currentTarget)}
              >
                <For each={reactionGroups()}>
                  {(g) => (
                    <span
                      class="chat-react"
                      classList={{ own: g.own }}
                      title={`${t('chat.reactedBy', { names: g.names.join(', '), emoji: g.emoji })}\n${props.revealed ? t('chat.hideReactions') : t('chat.showReactions')}`}
                    >
                      {g.emoji}
                      <Show when={g.names.length > 1}>
                        <span class="chat-react-n">{g.names.length}</span>
                      </Show>
                    </span>
                  )}
                </For>
              </button>
            </Show>
              <Show when={props.undoReact}>
                {(run) => (
                  <button type="button" class="chat-undo chat-react-undo" onClick={() => run()()}>
                    {t('common.undo')}
                  </button>
                )}
              </Show>
            </div>
          </Show>
        </div>
        <Show when={attachments().length > 0}>
          <div class="chat-att">
            <AttachmentChips messageId={id} list={attachments()} />
          </div>
        </Show>
        <Show when={props.last || props.m.sending || props.m.sendFailed || props.undo || props.failed}>
          <div class="chat-meta">
            <Show
              when={props.failed}
              fallback={<SendState m={props.m} class="chat-time" fallback={<time class="chat-time" dateTime={new Date(props.m.date * 1000).toISOString()}>{timeOfDay(props.m.date)}</time>} />}
            >
              {(f) => (
                <>
                  <span class="send-state chat-time failed">{t('composer.sendFailed', { message: f().message })}</span>
                  <span class="dot-sep">·</span>
                  <button type="button" class="chat-undo" onClick={() => f().again()}>
                    {t('composer.sendAgain')}
                  </button>
                  <span class="dot-sep">·</span>
                  <button type="button" class="chat-undo" onClick={() => f().edit()}>
                    {t('composer.edit')}
                  </button>
                </>
              )}
            </Show>
            <Show when={!props.failed && props.m.sendFailed}>
              <UnsentActions messageId={props.m.id} />
            </Show>
            <Show when={!props.failed && props.undo}>
              {(run) => (
                <>
                  <span class="dot-sep">·</span>
                  <button type="button" class="chat-undo" onClick={() => run()()}>
                    {t('common.undo')}
                  </button>
                </>
              )}
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}