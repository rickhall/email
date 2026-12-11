import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from 'solid-js';
import { api, errorMessage, events, type MessageSummary, type SendRequest, type ThreadSummary } from '../api';
import { accounts, chatOpen, chatPeek, folderById, foldersByAccount, openChat, setMainView, viewChatMessage } from '../state';
import { createMessageBody } from '../lib/body';
import { chatText, commonTail, htmlPictures, htmlText, signatureLines, withoutTail } from '../lib/chat';
import { pastedPictures, scalePicture } from '../lib/pictures';
import { loadSignatures } from '../lib/signatures';
import { chatUndoSeconds, sendingToast, type ComposeState } from '../lib/compose';
import { dayLine, longDate, smartDate, timeOfDay } from '../lib/format';
import { showToast } from './Toast';
import { LinkifiedText } from './Reader';
import { Avatar } from './Avatar';
import { ChatIcon } from './Icons';
import { t } from '../locales';

// A conversation as a chat (#131): its Inbox messages with the `$chat` keyword (the core's
// `tags::CHAT`), which the Inbox leaves out and the Chat tab lists. A bubble per message with
// only what its sender wrote this time (`lib/chat.ts`), the user's on the right (their replies,
// from Sent); a box at the bottom answers the newest message from the other side. What goes
// out is an ordinary reply (the quote under it), so it reads as mail in any other program.

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The time of day, or the day and time for another day. */
const dayOf = (ts: number) => new Date(ts * 1000).toDateString();

function Bubble(props: {
  m: MessageSummary;
  mine: boolean;
  first: boolean;
  onLoaded: () => void;
  /** Its text, once loaded, for learning its sender's signature. */
  onText: (text: string) => void;
  /** Signatures to cut off its end: its sender's, learned; the user's own, from Settings. */
  tails: string[][];
  /** "View message": the whole of it, in the mail view's reader. */
  onView: () => void;
}) {
  const body = createMessageBody(props.m.id);
  const [whole, setWhole] = createSignal(false);
  const parts = createMemo(() => {
    const d = body.shown()?.d;
    if (!d) return null;
    // Its plain text; or its HTML's, without the quote (and the whole, with it).
    const full = d.text ?? (d.html ? htmlText(d.html) : '');
    const all = (d.text ?? (d.html ? htmlText(d.html, true) : '')).trim();
    const c = chatText(full, props.m.fromName);
    return { text: c.text, cut: c.cut || full.trim() !== all, all };
  });
  /** What's shown: without a signature at its end. */
  const shownText = createMemo(() => {
    const p = parts();
    if (!p) return null;
    const text = props.tails.reduce((x, tail) => withoutTail(x, tail), p.text);
    return { text, cut: p.cut || text !== p.text };
  });
  createEffect(on(parts, (p) => p && props.onText(p.text)));
  // Its pictures: in its body (not the quote), and attached picture files (a click opens one).
  const [files] = createResource(
    () => body.shown()?.d ?? false,
    async (d) => {
      const pics = d.attachments.filter((a) => /^image\/(png|jpe?g|gif|webp)$/i.test(a.mime) && a.size <= 15 << 20);
      const urls = await Promise.all(pics.map((a) => api.pictureAttachment(props.m.id, a.index).catch(() => null)));
      return pics.map((a, i) => ({ index: a.index, name: a.name, src: urls[i] })).filter((x): x is { index: number; name: string; src: string } => !!x.src);
    },
  );
  const inline = createMemo(() => {
    const s = body.shown();
    // (Those in a signature too, with the whole message.)
    return s?.d.html ? htmlPictures(s.d.html, s.remote, whole() ? undefined : shownText()?.text) : [];
  });
  // Marked read once its words are on screen.
  createEffect(
    on(parts, (p) => {
      if (!p) return;
      props.onLoaded();
      if (props.m.unread) api.setRead(props.m.id, true).catch(() => {});
    }),
  );
  return (
    <div class="chat-row" classList={{ mine: props.mine, first: props.first }} data-mid={props.m.id}>
      <Show when={!props.mine}>
        <span class="chat-avatar">
          <Show when={props.first}>
            <Avatar name={props.m.fromName} addr={props.m.fromAddr} vouched={props.m.fromVouched} size={28} />
          </Show>
        </span>
      </Show>
      <div class="chat-bubble" title={longDate(props.m.date)}>
        <Show when={parts()} fallback={<span class="chat-loading">{props.m.snippet || '…'}</span>}>
          {(p) => (
            <>
              <Show when={whole() ? p().all : (shownText()?.text ?? p().text)}>
                {(x) => (
                  <div class="chat-text">
                    <LinkifiedText text={x()} />
                  </div>
                )}
              </Show>
              <Show when={inline().length + (files()?.length ?? 0) > 0}>
                <div class="chat-pics">
                  <For each={inline()}>{(src) => <img class="chat-pic" src={src} alt="" loading="lazy" />}</For>
                  <For each={files() ?? []}>
                    {(f) => (
                      <img
                        class="chat-pic file"
                        src={f.src}
                        alt={f.name}
                        title={f.name}
                        loading="lazy"
                        onClick={() => void api.openAttachment(props.m.id, f.index).catch((e) => showToast({ kind: 'error', text: errorMessage(e) }))}
                      />
                    )}
                  </For>
                </div>
              </Show>
              <span class="chat-links">
                <Show when={shownText()?.cut}>
                  <button type="button" class="chat-more" onClick={() => setWhole((v) => !v)}>
                    {whole() ? t('chatView.showLess') : t('chatView.showAll')}
                  </button>
                </Show>
                <button type="button" class="chat-more chat-view-msg" onClick={() => props.onView()}>
                  {t('chatView.viewMessage')}
                </button>
              </span>
            </>
          )}
        </Show>
        <span class="chat-time">{timeOfDay(props.m.date)}</span>
      </div>
    </div>
  );
}

/** The chat (#131) of the conversation `threadId` in the Inbox `folderId`. */
export function ChatView(props: { messages: MessageSummary[]; threadId: number; folderId: number }) {
  let scrollEl!: HTMLDivElement;
  let input!: HTMLTextAreaElement;
  /** The user, in this chat: the addresses of the account whose Inbox it's in (its own and those it
   *  sends as). Not the user's other accounts: mail from one of those is the other side, as when
   *  writing to themselves from another account. */
  const accountId = () => folderById(props.folderId)?.accountId;
  const [identities] = createResource(() => api.identities().catch(() => []));
  const emails = createMemo(() => {
    const id = accountId();
    const own = (accounts() ?? []).filter((a) => a.id === id).map((a) => a.email);
    const sendAs = (identities() ?? []).filter((i) => i.accountId === id).map((i) => i.email);
    return new Set([...own, ...sendAs].map((e) => e.toLowerCase()));
  });
  const mine = (m: MessageSummary) => {
    const role = folderById(m.folderId)?.role;
    return role === 'sent' || role === 'drafts' || emails().has(m.fromAddr.toLowerCase());
  };
  /** The chat: its messages in the Inbox, and the user's replies (in Sent), oldest first. One
   *  archived or deleted is ordinary mail again, out of it. */
  // Each message as the one first loaded with its id: the conversation is loaded again on every
  // change (a message marked read as it shows, sync), and new copies would make every bubble
  // again, each loading its words again, the chat shrinking and growing under the reader.
  const kept = new Map<number, MessageSummary>();
  const shown = createMemo(() =>
    props.messages
      .filter((m) => m.draftId == null && (m.folderId === props.folderId || folderById(m.folderId)?.role === 'sent'))
      .map((m) => {
        const k = kept.get(m.id);
        if (k && k.fromAddr === m.fromAddr && k.folderId === m.folderId) return k;
        kept.set(m.id, m);
        return m;
      }),
  );
  const other = createMemo(() => [...shown()].reverse().find((m) => !mine(m)) ?? null);
  const [text, setText] = createSignal('');
  // Signatures: each sender's, as their messages here share it; the user's own, from Settings.
  const [texts, setTexts] = createSignal<Record<number, string>>({});
  const [own] = createResource(() => loadSignatures().then((s) => s.signatures.map((x) => signatureLines(htmlText(x.html, true))).filter((l) => l.length > 0), () => []));
  const learned = createMemo(() => {
    const by = new Map<string, string[]>();
    for (const m of shown()) {
      const x = texts()[m.id];
      if (x != null) by.set(m.fromAddr.toLowerCase(), [...(by.get(m.fromAddr.toLowerCase()) ?? []), x]);
    }
    return new Map([...by].map(([k, v]) => [k, commonTail(v)]));
  });
  const tailsOf = (m: MessageSummary) => [learned().get(m.fromAddr.toLowerCase()) ?? [], ...(mine(m) ? (own() ?? []) : [])];
  const [sending, setSending] = createSignal(false);
  /** Pictures pasted into the box, sent in the message as the compose window would. */
  const [pics, setPics] = createSignal<{ src: string; width: number; height: number }[]>([]);
  const onPaste = (e: ClipboardEvent) => {
    const found = pastedPictures(e.clipboardData);
    if (!found.length) return;
    e.preventDefault();
    for (const f of found) {
      scalePicture(f, { max: 1600, budget: 900_000, showMax: 480 }).then(
        (p) => setPics((cur) => [...cur, p]),
        () => showToast({ kind: 'error', text: t('pictures.unreadable') }),
      );
    }
  };

  // At the bottom when opened and when a message comes, as a chat is read; and kept there
  // while bubbles grow (their text, then pictures, load after them), unless the user has
  // scrolled up to read.
  let itemsEl!: HTMLDivElement;
  let atBottom = true;
  /** When the user last scrolled (wheel, keys, the scroll bar, a finger); Infinity while dragging. */
  let userScrolled = -Infinity;
  const toBottom = () => {
    scrollEl.scrollTop = scrollEl.scrollHeight;
  };
  createEffect(on(() => shown().length, () => requestAnimationFrame(toBottom)));
  onMount(() => {
    // (In the next frame: scrolling inside the observer's own call would loop it.)
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => atBottom && toBottom());
    });
    ro.observe(itemsEl);
    ro.observe(scrollEl);
    onCleanup(() => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    });
  });
  // Shown once its bubbles have their words (or after a moment), already at the bottom: not
  // drawn bubble by bubble, the view jumping as each fills.
  const [ready, setReady] = createSignal(false);
  const loaded = new Set<number>();
  const settle = () => {
    if (ready()) return;
    toBottom();
    setReady(true);
  };
  const readyTimer = setTimeout(settle, 700);
  onCleanup(() => clearTimeout(readyTimer));
  const bubbleLoaded = (id: number) => {
    loaded.add(id);
    if (atBottom) toBottom();
    if (shown().every((m) => loaded.has(m.id))) requestAnimationFrame(settle);
  };

  async function send() {
    const body = text().trim();
    const target = other() ?? shown()[shown().length - 1];
    if ((!body && pics().length === 0) || !target || sending()) return;
    setSending(true);
    try {
      const r = await api.replyContext(target.id, 'reply');
      const html =
        (body ? `<p>${escapeHtml(body).replace(/\n/g, '<br>')}</p>` : '') +
        pics()
          .map((p) => `<p><img src="${p.src}" width="${p.width}" height="${p.height}"></p>`)
          .join('');
      // As the compose window would have it: Undo reopens it there.
      const draft: Omit<ComposeState, 'key'> = {
        mode: 'reply',
        accountId: r.accountId,
        fromIdentity: r.fromIdentity,
        to: r.to,
        cc: r.cc,
        bcc: [],
        showCc: r.cc.length > 0,
        subject: r.subject,
        html,
        replyingTo: r.replyingTo,
        forwarding: null,
        quoteHtml: r.quoteHtml,
        quoteRemote: r.remoteAllowed,
        fwdAttachments: [],
        signatureId: null,
        signatureHtml: null,
        edited: true,
      };
      const request: SendRequest = {
        accountId: r.accountId,
        fromIdentity: r.fromIdentity,
        to: r.to,
        cc: r.cc,
        bcc: [],
        subject: r.subject,
        html: html + (r.quoteHtml ?? ''),
        attachments: [],
        replyingTo: r.replyingTo,
        forwarding: null,
        forwardAttachments: [],
        forwardMessages: [],
        draft: { ...draft, key: 0 },
        draftId: null,
        listed: true,
        replaces: null,
        delaySecs: chatUndoSeconds(),
      };
      const q = await api.sendMessage(request);
      setText('');
      setPics([]);
      input.style.height = '';
      sendingToast(q.id, q.sendAt);
    } catch (e) {
      showToast({ kind: 'error', text: errorMessage(e) });
    } finally {
      setSending(false);
      input.focus();
    }
  }

  return (
    <div class="chat-view">
      <div
        class="chat-scroll"
        classList={{ 'chat-waiting': !ready() }}
        ref={scrollEl}
        tabIndex={-1}
        onScroll={() => {
          // Back at the bottom: kept there again. Away from it: only when the user scrolled
          // (not the view's own moves as bubbles grow or shrink).
          if (!ready()) return;
          const end = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 40;
          if (end) atBottom = true;
          else if (performance.now() - userScrolled < 600) atBottom = false;
        }}
        onWheel={(e) => e.deltaY < 0 && (userScrolled = performance.now())}
        onKeyDown={(e) => ['ArrowUp', 'PageUp', 'Home', ' '].includes(e.key) && (userScrolled = performance.now())}
        onPointerDown={() => (userScrolled = Infinity)}
        onPointerUp={() => (userScrolled = performance.now())}
        onTouchMove={() => (userScrolled = performance.now())}
      >
        <div class="chat-items" ref={itemsEl}>
        <For each={shown()}>
          {(m, i) => {
            const prev = () => shown()[i() - 1];
            const newDay = () => !prev() || dayOf(prev()!.date) !== dayOf(m.date);
            const first = () => newDay() || !prev() || mine(prev()!) !== mine(m) || prev()!.fromAddr !== m.fromAddr;
            return (
              <>
                <Show when={newDay()}>
                  <div class="chat-day">{dayLine(m.date)}</div>
                </Show>
                <Bubble
                  m={m}
                  mine={mine(m)}
                  first={first()}
                  onLoaded={() => bubbleLoaded(m.id)}
                  onText={(x) => setTexts((cur) => ({ ...cur, [m.id]: x }))}
                  tails={tailsOf(m)}
                  onView={() => viewChatMessage({ threadId: props.threadId, folderId: props.folderId }, m)}
                />
              </>
            );
          }}
        </For>
        </div>
      </div>
      <form
        class="chat-compose"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <Show when={pics().length > 0}>
          <div class="chat-pending">
            <For each={pics()}>
              {(p, i) => (
                <span class="chat-pending-pic">
                  <img src={p.src} alt="" />
                  <button type="button" aria-label={t('chatView.removePicture')} onClick={() => setPics((cur) => cur.filter((_, k) => k !== i()))}>
                    ×
                  </button>
                </span>
              )}
            </For>
          </div>
        </Show>
        <textarea
          ref={input}
          onPaste={onPaste}
          class="chat-input"
          rows={1}
          value={text()}
          placeholder={t('chatView.placeholder', { name: other()?.fromName || other()?.fromAddr || '' })}
          onInput={(e) => {
            setText(e.currentTarget.value);
            // Grows with what's written, up to a few lines.
            e.currentTarget.style.height = '';
            e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 160)}px`;
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button type="submit" class="btn primary chat-send" disabled={(!text().trim() && pics().length === 0) || sending()}>
          {t('chatView.send')}
        </button>
      </form>
    </div>
  );
}

/** The Inbox of the account `folderId` belongs to: where its chats are. */
function inboxOf(folderId: number) {
  const accountId = folderById(folderId)?.accountId;
  return accountId == null ? undefined : (foldersByAccount[accountId] ?? []).find((f) => f.role === 'inbox' && f.selectable);
}

/** The header's Chat button (#131): the conversation as a chat, in the Chat tab (and out of the
 *  Inbox); or, for a chat's message opened from there, back to it. */
export function ChatButton(props: { messageId: number | null; folderId: number | null; threadId: number | null }) {
  const peeked = () => {
    const p = chatPeek();
    return p != null && p.threadId === props.threadId;
  };
  const make = async () => {
    const { messageId, folderId, threadId } = props;
    if (messageId == null || folderId == null || threadId == null) return;
    const inbox = inboxOf(folderId);
    try {
      await api.applyAction({ kind: 'chat', on: true }, [messageId], folderId);
      if (inbox) openChat({ threadId, folderId: inbox.id });
    } catch (e) {
      showToast({ kind: 'error', text: errorMessage(e) });
    }
  };
  return (
    <button
      type="button"
      class="chat-toggle"
      disabled={!peeked() && (props.messageId == null || props.threadId == null)}
      title={peeked() ? t('chatView.backToChat') : t('chatView.showAsChat')}
      onClick={() => (peeked() ? openChat() : void make())}
    >
      <ChatIcon size={14} />
      <span>{peeked() ? t('chatView.backToChat') : t('chatView.toggle')}</span>
    </button>
  );
}

/** The chat of a conversation, loaded by itself (the single-message reader's), kept up to date. */
export function ThreadChat(props: { threadId: number; folderId: number }) {
  const [messages, setMessages] = createSignal<MessageSummary[] | null>(null);
  let token = 0;
  const load = async () => {
    const my = ++token;
    try {
      const v = await api.getThread(props.threadId, props.folderId, 'all', true);
      if (my === token) setMessages(v.messages);
    } catch (e) {
      if (my === token) showToast({ kind: 'error', text: errorMessage(e) });
    }
  };
  createEffect(on(() => [props.threadId, props.folderId], () => void load()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const un = events.onMessagesChanged(() => {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 120);
  });
  onCleanup(() => {
    token++;
    clearTimeout(timer);
    void un.then((f) => f());
  });
  return (
    <Show when={messages()}>
      {(ms) => <ChatView messages={ms()} threadId={props.threadId} folderId={props.folderId} />}
    </Show>
  );
}

/** The Chat tab (#131): every account's chats, newest first, beside the one open. */
export function ChatsView() {
  const [chats, setChats] = createSignal<ThreadSummary[] | null>(null);
  let token = 0;
  const load = async () => {
    const my = ++token;
    const inboxes = (accounts() ?? []).map((a) => (foldersByAccount[a.id] ?? []).find((f) => f.role === 'inbox' && f.selectable)).filter((f) => f != null);
    try {
      const pages = await Promise.all(inboxes.map((f) => api.listThreads(f.id, 0, 500, 'folder', false, { chats: true })));
      if (my === token) setChats(pages.flatMap((p) => p.threads).sort((a, b) => b.date - a.date));
    } catch (e) {
      if (my === token) showToast({ kind: 'error', text: errorMessage(e) });
    }
  };
  createEffect(on(() => (accounts() ?? []).map((a) => (foldersByAccount[a.id] ?? []).length).join(), () => void load()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const un = events.onMessagesChanged(() => {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 150);
  });
  onCleanup(() => {
    token++;
    clearTimeout(timer);
    void un.then((f) => f());
  });
  /** The chat open: the one asked for while it's a chat, else the newest. */
  const current = createMemo(() => {
    const list = chats() ?? [];
    const at = chatOpen();
    return list.find((c) => at != null && c.id === at.threadId && c.folderId === at.folderId) ?? list[0] ?? null;
  });
  const currentKey = createMemo(() => {
    const c = current();
    return c ? `${c.id}:${c.folderId}` : null;
  });
  const end = async (c: ThreadSummary) => {
    try {
      const r = await api.applyAction({ kind: 'chat', on: false }, [c.latestMessageId], c.folderId);
      showToast({
        kind: 'ok',
        text: t('chats.ended'),
        action: r.opId != null && r.undoable ? { label: t('common.undo'), run: () => void api.undoAction(r.opId!) } : undefined,
      });
    } catch (e) {
      showToast({ kind: 'error', text: errorMessage(e) });
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !(e.target instanceof HTMLTextAreaElement)) setMainView('mail');
  };
  return (
    <div class="chats" onKeyDown={onKey}>
      <div class="chats-list" role="list" aria-label={t('chats.title')}>
        <div class="chats-head">{t('chats.title')}</div>
        <Show when={chats()}>
          {(list) => (
            <Show when={list().length > 0} fallback={<p class="chats-empty">{t('chats.empty')}</p>}>
              <For each={list()}>
                {(c) => (
                  <button
                    type="button"
                    role="listitem"
                    class="chats-row"
                    classList={{ on: current()?.id === c.id && current()?.folderId === c.folderId, unread: c.unread }}
                    onClick={() => openChat({ threadId: c.id, folderId: c.folderId })}
                  >
                    <Avatar name={c.participants[0] ?? null} addr={c.fromAddr ?? ''} vouched={c.fromVouched} size={34} />
                    <span class="chats-row-text">
                      <span class="chats-name">{c.participants.join(', ') || (c.fromAddr ?? '')}</span>
                      <span class="chats-snippet">{c.snippet ?? c.subject}</span>
                    </span>
                    <span class="chats-date">{smartDate(c.date)}</span>
                  </button>
                )}
              </For>
            </Show>
          )}
        </Show>
      </div>
      <div class="chats-pane">
        {/* Made again only for another chat: a reload of the list keeps what's being written. */}
        <Show when={currentKey()} keyed fallback={<div class="chats-none">{chats() ? t('chats.none') : ''}</div>}>
          {(key) => {
            const [threadId, folderId] = key.split(':').map(Number) as [number, number];
            return (
              <>
                <header class="chats-pane-head">
                  <span class="chats-pane-title">{current()?.participants.join(', ') || (current()?.fromAddr ?? '')}</span>
                  <span class="chats-pane-subject">{current()?.subject}</span>
                  <button type="button" class="btn secondary chats-end" title={t('chats.endTitle')} onClick={() => current() && void end(current()!)}>
                    {t('chats.end')}
                  </button>
                </header>
                <ThreadChat threadId={threadId} folderId={folderId} />
              </>
            );
          }}
        </Show>
      </div>
    </div>
  );
}
