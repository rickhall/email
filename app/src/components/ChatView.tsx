import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from 'solid-js';
import { createStore } from 'solid-js/store';
import { api, errorMessage, type FileInfo, type FolderRole, type MessageDetail, type MessageSummary } from '../api';
import { createMessageBody } from '../lib/body';
import { PICTURE, commonTail, mayBeReaction, newText, pictureLine, reactionEmoji, withoutSignOff, withoutTail } from '../lib/chat';
import { GMAIL_LIMIT, QUOTE_STYLE, sendingToast, sendReplyNow } from '../lib/compose';
import { onFileDropOn, pickFiles } from '../lib/windows';
import { pastedPictures, scalePicture } from '../lib/pictures';
import { dayLabel, fmtSize, longDate, timeOfDay } from '../lib/format';
import { localSetting } from '../lib/settings';
import { accountMark, accounts, accountTitle, folderById, readChangeCount } from '../state';
import { accountLogo } from '../lib/accountLogos';
import { t } from '../locales';
import { showToast } from './Toast';
import { ArrowUpIcon, ChevronIcon, CloseIcon, PaperclipIcon, RoleIcon, SmileIcon } from './Icons';
import { EmojiPicker } from './EmojiPicker';
import { CardActions, type ActionTarget } from './Actions';
import { bodyMenu } from './BodyMenu';
import { AttachmentChips, Avatar, LinkifiedText } from './Reader';
import { SendState } from './MessageList';

// A conversation as a chat (#131): the same messages, drawn as bubbles with only what each one
// adds, and a box at the bottom that sends an ordinary reply. Nothing about the mail changes:
// it's how this conversation is shown here, remembered on this computer.

/** The conversations shown as a chat, by thread id (the newest 500). */
const [chatThreads, setChatThreads] = localSetting<number[]>('chat.threads', (v) =>
  Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)).slice(-500) : [],
);
export const isChat = (threadId: number) => chatThreads().includes(threadId);
export function setChat(threadId: number, on: boolean): void {
  const rest = chatThreads().filter((x) => x !== threadId);
  setChatThreads(on ? [...rest, threadId].slice(-500) : rest);
}

// ------------------------------------------------------------- a message's text

const BLOCK = new Set(['p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'table', 'ul', 'ol', 'section', 'article', 'header', 'footer', 'dl', 'dt', 'dd', 'hr']);

/** The containers mail programs put a signature in: Gmail's, Outlook's, Thunderbird's, and this
 *  app's own (`lib/signatures.ts`). */
const SIGNATURE = '.gmail_signature, [data-smartmail="gmail_signature"], #Signature, .moz-signature, [id^="ms-outlook-mobile-signature"], div.signature';

/** The pictures the chat has read, by their lines' names (see `pictureLine`). */
const pictures = new Map<string, string>();

/** An HTML message's text: paragraphs apart (a blank line), line breaks and other blocks as
 *  lines, quotes (<blockquote>) as "> " lines, an inline picture (one the message carries, as a
 *  data: URL) as a line naming it, a signature's container under a "-- " line (where `newText`
 *  cuts, the whole message keeping it), styles left out. Outlook writes each
 *  line as a paragraph of its own (`MsoNormal`, no margin), with an empty one between
 *  paragraphs: those are lines. */
function htmlText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('style, script, title, head').forEach((e) => e.remove());
  const walk = (node: Node): string => {
    let s = '';
    node.childNodes.forEach((c) => {
      if (c.nodeType === Node.TEXT_NODE) s += (c.textContent ?? '').replace(/\s+/g, ' ');
      else if (c.nodeType === Node.ELEMENT_NODE) {
        const tag = (c as Element).tagName.toLowerCase();
        if (tag === 'br') s += '\n';
        else if (tag === 'img') {
          // Its own, not one from the web (those aren't loaded), and not a 1×1 tracking pixel.
          const img = c as HTMLImageElement;
          const src = img.getAttribute('src') ?? '';
          const tiny = ['width', 'height'].some((a) => Number(img.getAttribute(a) || 99) <= 2);
          if (/^data:image\//i.test(src) && !tiny) {
            const line = pictureLine(src);
            pictures.set(line.match(PICTURE)![1]!, src);
            s += `\n${line}\n`;
          }
        } else if ((c as Element).matches(SIGNATURE)) {
          s += `\n-- \n${walk(c)}\n`;
        } else if (tag === 'blockquote') {
          const inner = walk(c).replace(/\n{3,}/g, '\n\n').trim();
          s += `\n${inner.split('\n').map((l) => `> ${l.trim()}`).join('\n')}\n`;
        } else if (tag === 'p' && !(c as Element).classList.contains('MsoNormal')) s += `\n${walk(c)}\n\n`;
        else if (BLOCK.has(tag)) s += `\n${walk(c)}\n`;
        else s += walk(c);
      }
    });
    return s;
  };
  return walk(doc.body)
    .split('\n')
    .map((l) => l.replace(/^ +| +$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A paragraph: its text, and its pictures where they are. */
function Para(props: { text: string }) {
  const runs = createMemo(() => {
    const out: { pic?: string; text?: string }[] = [];
    for (const line of props.text.split('\n')) {
      const m = line.trim().match(PICTURE);
      const last = out[out.length - 1];
      if (m) out.push({ pic: pictures.get(m[1]!) });
      else if (last && last.text != null) last.text += `\n${line}`;
      else out.push({ text: line });
    }
    return out.filter((r) => r.pic || r.text?.trim());
  });
  return (
    <p class="chat-p">
      <For each={runs()}>
        {(r) => (r.pic ? <img class="chat-pic" src={r.pic} alt="" draggable={false} /> : <LinkifiedText text={r.text!.replace(/^\n+|\n+$/g, '')} />)}
      </For>
    </p>
  );
}

/** Text as shown in a bubble: its paragraphs (a little apart; a line break within one stays a
 *  line break), and lines marked with ">" (a reply written between the lines it answers) as a
 *  quote. */
function BubbleText(props: { text: string }) {
  const parts = createMemo(() => {
    const out: { quote: boolean; text: string }[] = [];
    for (const line of props.text.split('\n')) {
      const quote = /^\s*>/.test(line);
      const text = quote ? line.replace(/^\s*>\s?/, '').replace(/^(\s*>\s?)+/, '') : line;
      const last = out[out.length - 1];
      if (last && last.quote === quote) last.text += `\n${text}`;
      else out.push({ quote, text });
    }
    return out
      .map((p) => ({ quote: p.quote, paras: p.text.split(/\n\s*\n/).map((x) => x.replace(/^\n+|\n+$/g, '')).filter((x) => x.trim()) }))
      .filter((p) => p.paras.length);
  });
  return (
    <For each={parts()}>
      {(p) => (
        <div class={p.quote ? 'chat-quote' : 'chat-text'}>
          <For each={p.paras}>{(para) => <Para text={para} />}</For>
        </div>
      )}
    </For>
  );
}

// ------------------------------------------------------------- the chat

type Me = { name: string; email: string } | undefined;

/** What each message's bubble shows, worked out from the whole conversation. */
/** The folder a message is in, named as the cards' rows name it. */
type Where = { name: string; role: FolderRole | null };

interface Shown {
  text: string;
  full: string;
  cut: boolean;
}

/** A message's whole text: from its HTML, as the writer saw it, when there is one (a plain-text
 *  part may have lost its paragraphs: one made from HTML often has a line break where a
 *  paragraph ended). */
const textOf = (d: MessageDetail) => (d.html ? htmlText(d.html) : (d.text ?? ''));

/** A message not shown as a bubble (a reaction, or one that may be): its body fetched and its
 *  text read all the same; read once it's in, as its badge is then in sight. */
function Unseen(props: { m: MessageSummary; onText: (full: string) => void; /** not in sight at all */ unseen?: boolean }) {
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

/** The emoji a reaction offers first (#131); + opens the picker for any other. */
const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

export function ChatView(props: {
  threadId: number;
  messages: MessageSummary[];
  me: Me;
  /** The folder it was opened from: a message elsewhere says where it is. */
  here: number;
  /** A message's own actions, as its card has them. */
  actions: (m: MessageSummary) => ActionTarget;
  /** Something was sent: the conversation looks again (the reply's copy in Sent joins it). */
  onSent: () => void;
  ref?: (el: HTMLElement) => void;
}) {
  /** Each message's whole text, once its body is in. */
  const [texts, setTexts] = createStore<Record<number, string>>({});
  const mine = (m: MessageSummary) =>
    folderById(m.folderId)?.role === 'sent' || (!!props.me && m.fromAddr.toLowerCase() === props.me.email.toLowerCase());
  /** Where a message is, when not in the folder the chat was opened from (a single one archived
   *  or moved stays in the chat, so it says where it went). Not the user's own in Sent: that's
   *  where they always are. */
  const whereOf = (m: MessageSummary): Where | null => {
    if (m.folderId === props.here) return null;
    const f = folderById(m.folderId);
    if (f?.role === 'sent' && mine(m)) return null;
    return { name: f?.displayName ?? t('conversationView.anotherFolder'), role: f?.role ?? null };
  };

  // ---- what's read and shown: the newest messages, as many as fill the chat and a screen more,
  // older ones as it's scrolled up. A long conversation's messages can be large (every reply
  // carrying the pictures quoted before it), so they're not all read at once.
  const BATCH = 5;
  /** The oldest message shown: it and those after it are the bubbles. */
  const [fromId, setFromId] = createSignal<number | null>(null);
  let lastFrom = 0;
  const fromIdx = createMemo(() => {
    const list = props.messages;
    const id = fromId();
    const at = id == null ? -1 : list.findIndex((m) => m.id === id);
    if (at >= 0) return (lastFrom = at);
    if (id != null) return (lastFrom = Math.max(0, Math.min(lastFrom, list.length - 1)));
    // At first: the newest few, and every one not read yet.
    const unread = list.findIndex((m) => m.unread);
    return (lastFrom = Math.max(0, Math.min(list.length - BATCH, unread < 0 ? list.length : unread)));
  });
  createEffect(() => {
    const list = props.messages;
    if (fromId() == null && list.length) setFromId(list[fromIdx()]!.id);
  });
  /** The oldest bubble: older ones read come in above all at once, once they're all read, so
   *  what's in sight moves once (and is put back) rather than with each. */
  const [bubblesFromId, setBubblesFromId] = createSignal<number | null>(null);
  const bubblesFrom = createMemo(() => {
    const id = bubblesFromId();
    const at = id == null ? -1 : props.messages.findIndex((m) => m.id === id);
    return at >= 0 ? Math.max(at, fromIdx()) : fromIdx();
  });
  /** Read but not shown: what the bubbles are compared with (the message before the oldest, and
   *  those they reply to) when it's older than them. */
  const comparedOnly = createMemo(() => {
    const list = props.messages;
    const start = fromIdx();
    const ids = new Set<number>();
    if (start > 0) ids.add(list[start - 1]!.id);
    const index = new Map(list.map((m, i) => [m.id, i]));
    for (const m of list.slice(start)) {
      const r = m.repliesTo != null ? index.get(m.repliesTo) : undefined;
      if (r != null && r < start) ids.add(m.repliesTo!);
    }
    return list.filter((m) => ids.has(m.id));
  });

  /** Every bubble's text: what's new against the messages before it, then without the closing
   *  lines all of a sender's messages share (their signature, learned from what they wrote above
   *  each quote). A message waits for the texts of those before it. */
  const shown = createMemo(() => {
    const out = new Map<number, Shown>();
    const own = new Map<number, string>();
    const bySender = new Map<string, number[]>();
    const list = props.messages;
    const index = new Map(list.map((m, i) => [m.id, i]));
    for (let i = fromIdx(); i < list.length; i++) {
      const m = list[i]!;
      const full = texts[m.id];
      if (full == null) continue;
      // Compared with the message before it and the one it replies to: what it quotes is in
      // them (each quoting those before), so the rest of the conversation needn't be read.
      const earlier: string[] = [];
      const r = m.repliesTo != null ? index.get(m.repliesTo) : undefined;
      if (r != null && r < i - 1) {
        const t = texts[m.repliesTo!];
        if (t == null) continue;
        earlier.push(t);
      }
      if (i > 0) {
        const t = texts[list[i - 1]!.id];
        if (t == null) continue;
        earlier.push(t);
      }
      const n = newText(full, earlier);
      out.set(m.id, { text: n.text, full, cut: n.cut });
      own.set(m.id, n.own);
      const k = m.fromAddr.toLowerCase();
      bySender.set(k, [...(bySender.get(k) ?? []), m.id]);
    }
    for (const ids of bySender.values()) {
      const tail = commonTail(ids.map((id) => own.get(id)!));
      if (!tail.length) continue;
      for (const id of ids) {
        const s = out.get(id)!;
        const text = withoutTail(s.text, tail);
        if (text !== s.text) out.set(id, { ...s, text, cut: true });
      }
    }
    // A signature under the writer's name and a sign-off, where it wasn't learned.
    for (const m of props.messages) {
      const s = out.get(m.id);
      if (!s) continue;
      const text = withoutSignOff(s.text, m.fromName);
      if (text !== s.text) out.set(m.id, { ...s, text, cut: true });
    }
    return out;
  });

  // ---- reactions (#131): shown on the message they answer, not as bubbles of their own
  /** Each reaction: the earlier message here it answers (its In-Reply-To; not a reaction itself)
   *  and its emoji. One sent as a reaction (Gmail's format, RFC 9078's), or a reply that is only
   *  an emoji (one to three, its quote and signature gone), as programs without reactions send. */
  const reactions = createMemo(() => {
    const out = new Map<number, { on: number; emoji: string }>();
    const index = new Map(props.messages.map((m, i) => [m.id, i]));
    props.messages.forEach((m, i) => {
      const on = m.repliesTo;
      if (on == null || (index.get(on) ?? i) >= i || out.has(on)) return;
      const s = shown().get(m.id);
      const emoji = m.reaction || (s ? reactionEmoji(s.text) : null);
      if (emoji) out.set(m.id, { on, emoji });
    });
    return out;
  });
  /** Each bubble's reactions, in the order they came. */
  const reactionsOn = createMemo(() => {
    const out = new Map<number, { m: MessageSummary; emoji: string }[]>();
    for (const m of props.messages) {
      const r = reactions().get(m.id);
      if (r) out.set(r.on, [...(out.get(r.on) ?? []), { m, emoji: r.emoji }]);
    }
    return out;
  });
  /** Bubbles whose reactions are shown as messages too (their badge clicked). */
  const [revealed, setRevealed] = createSignal(new Set<number>());
  /** Messages that came in while the chat is open, until their body is in (at most a few
   *  seconds): one may turn out to be a reaction, so it isn't shown as a bubble first. */
  const [arriving, setArriving] = createSignal(new Set<number>());
  /** Messages that came in while the chat is open: they slide in (older ones loaded above don't). */
  const cameIn = new Set<number>();
  {
    let seen: Set<number> | null = null;
    createEffect(
      on(
        () => props.messages,
        (list) => {
          if (seen) for (const m of list) if (!seen.has(m.id)) cameIn.add(m.id);
          const fresh = seen ? list.filter((m) => !seen!.has(m.id) && !m.hasBody).map((m) => m.id) : [];
          seen = new Set(list.map((m) => m.id));
          if (!fresh.length) return;
          setArriving(new Set([...arriving(), ...fresh]));
          setTimeout(() => setArriving(new Set([...arriving()].filter((id) => !fresh.includes(id)))), 5000);
        },
      ),
    );
  }
  /** Not a bubble: a reaction (unless its bubble's are shown); and, until that's known, a
   *  message just come in without its body, or one whose first words are emoji while its text
   *  is read, so a reaction doesn't show as a bubble and then go. */
  const hidden = (m: MessageSummary) => {
    const r = reactions().get(m.id);
    if (r) return !revealed().has(r.on);
    if (!m.hasBody && arriving().has(m.id)) return true;
    return !shown().has(m.id) && mayBeReaction(m.snippet);
  };
  /** The messages shown as bubbles. */
  const list = createMemo(() => props.messages.slice(bubblesFrom()).filter((m) => !hidden(m)));

  const people = createMemo(() => new Set(props.messages.filter((m) => !mine(m) && !reactions().has(m.id)).map((m) => m.fromAddr.toLowerCase())).size);
  /** A bubble chosen to answer (Reply on its menu), and what of it: the part selected, else
   *  all it shows. Shown over the box, and quoted in the reply. */
  const [answering, setAnswering] = createSignal<{ id: number; text: string } | null>(null);
  /** The newest message from someone else that isn't a reaction (else the newest). */
  const newest = createMemo(() => {
    const msgs = list();
    return [...msgs].reverse().find((m) => !mine(m) && !reactions().has(m.id)) ?? msgs[msgs.length - 1] ?? null;
  });
  /** While something is written in the box: the message it was answering when writing began. A
   *  message coming in meanwhile doesn't change what the reply answers (a 👍 meant for what was
   *  read isn't put on what wasn't). */
  const [held, setHeld] = createSignal<number | null>(null);
  /** The message the box answers: the one chosen, else the one held while writing, else the
   *  newest from someone else (else the newest). */
  const replyTo = createMemo(() => {
    const msgs = list();
    const chosen = answering();
    const h = held();
    return (chosen && msgs.find((m) => m.id === chosen.id)) || (h != null && msgs.find((m) => m.id === h)) || newest();
  });
  /** The chosen bubble, while it's still in the conversation. */
  const answered = createMemo(() => {
    const a = answering();
    return a && list().some((m) => m.id === a.id) ? a : null;
  });
  function answer(id: number, text: string) {
    setAnswering({ id, text: text.trim() });
    box?.focus();
  }
  /** The account the reply goes from (the conversation's): its marker by the box, as in the rail. */
  const account = createMemo(() => {
    const id = folderById(replyTo()?.folderId ?? -1)?.accountId;
    return accounts()?.find((a) => a.id === id);
  });
  const firstName = (m: MessageSummary) => (m.fromName || m.fromAddr).split(/[\s@]/)[0];

  // Laid out: a divider before each new day, and messages from one person within a few minutes
  // of each other as one group (one avatar, one time, their corners joined).
  const layout = createMemo(() => {
    const out = new Map<number, { day: string | null; first: boolean; last: boolean }>();
    const msgs = list();
    const dayOf = (m: MessageSummary) => new Date(m.date * 1000).toDateString();
    const together = (a: MessageSummary | undefined, b: MessageSummary | undefined) =>
      !!a && !!b && a.fromAddr.toLowerCase() === b.fromAddr.toLowerCase() && Math.abs(b.date - a.date) < 5 * 60 && dayOf(a) === dayOf(b);
    msgs.forEach((m, i) => {
      const prev = msgs[i - 1];
      const newDay = !prev || dayOf(prev) !== dayOf(m);
      out.set(m.id, { day: newDay ? dayLabel(m.date) : null, first: newDay || !together(prev, m), last: !together(m, msgs[i + 1]) });
    });
    return out;
  });
  const at = (id: number) => layout().get(id) ?? { day: null, first: true, last: true };
  // The groups (runs), each in a box of its own: its bubbles all as wide as its widest, one block.
  const runs = createMemo(() => {
    const out: MessageSummary[][] = [];
    for (const m of list()) {
      if (at(m.id).first || !out.length) out.push([m]);
      else out[out.length - 1]!.push(m);
    }
    return out;
  });
  /** The runs by their first message: a run's bubbles stay as they are while runs come in above
   *  it (older messages) or it grows (a new one). */
  const runKeys = createMemo(() => runs().map((r) => r[0]!.id), [], { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) });
  const runById = createMemo(() => new Map(runs().map((r) => [r[0]!.id, r])));

  // ---- scrolling: opened at the newest; kept there while it is, as bodies load and replies come
  let scrollEl!: HTMLDivElement;
  let inner!: HTMLDivElement;
  let stick = true;
  // Followed until the user moves up, and again once they're back at the end. (Not told by the
  // distance alone: a scroll event comes a moment after the scroll, and a bubble filled in
  // meanwhile would look like the user leaving the end.)
  let lastTop = 0;
  const onScroll = () => {
    const top = scrollEl.scrollTop;
    if (scrollEl.scrollHeight - top - scrollEl.clientHeight < 48) stick = true;
    else if (top < lastTop) stick = false;
    lastTop = top;
    if (top < scrollEl.clientHeight * 2) older();
  };
  const toBottom = () => {
    if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
  };
  // A bubble acted on (archived, tagged…) stays where it was on screen while the change lands,
  // whatever grows around it (its folder's mark), rather than the end being followed.
  // Held by its message, so it's found again should its bubble be made anew. A scroll since
  // (the user's, or a bubble keeping its own button in place) moves where it's held.
  let anchor: { mid: string; top: number; until: number; at: number } | null = null;
  const rowOf = (mid: string) => inner?.querySelector<HTMLElement>(`.chat-row[data-mid="${mid}"]`) ?? null;
  const holdPlace = (el: HTMLElement, ms = 5000) => {
    const row = el.closest<HTMLElement>('.chat-row');
    if (row?.dataset.mid) anchor = { mid: row.dataset.mid, top: row.getBoundingClientRect().top, until: performance.now() + ms, at: scrollEl.scrollTop };
  };
  /** Puts the held bubble back where it was on screen; false when none is held. */
  const keepPlace = () => {
    const row = anchor && performance.now() < anchor.until ? rowOf(anchor.mid) : null;
    if (!anchor || !row) {
      anchor = null;
      return false;
    }
    anchor.top -= scrollEl.scrollTop - anchor.at;
    const by = row.getBoundingClientRect().top - anchor.top;
    if (by) scrollEl.scrollTop += by;
    anchor.at = scrollEl.scrollTop;
    return true;
  };
  const ro = new ResizeObserver(() => {
    if (!keepPlace() && stick) toBottom();
    older();
  });
  onCleanup(() => ro.disconnect());
  // Older messages: once every one read has its text (so what they fill is known), the next
  // few while they fill less than the chat and two screens more, or the chat is scrolled to
  // within two screens of its top, so they're mostly in before the top is reached. Read, they
  // come in above all at once, the bubble at the top staying where it is on screen. What's above
  // the view is measured where it will be: the held bubble put back, or the end while it's
  // followed (the chat is scrolled there after the layout, and bodies already read come in
  // before it).
  const settled = () => props.messages.slice(fromIdx()).every((m) => shown().has(m.id));
  const older = () => {
    if (!scrollEl || !settled()) return;
    keepPlace();
    const room = scrollEl.clientHeight;
    if (!room) return;
    const i = fromIdx();
    if (bubblesFrom() > i) {
      // A bubble already held (one acted on, opened) stays the one held.
      const top = inner.querySelector<HTMLElement>('.chat-row');
      if (anchor) anchor.until = Math.max(anchor.until, performance.now() + 1000);
      else if (top && !stick) holdPlace(top, 1000);
      setBubblesFromId(props.messages[i]!.id);
      return;
    }
    if (i <= 0) return;
    const above = stick ? scrollEl.scrollHeight - room : scrollEl.scrollTop;
    if (scrollEl.scrollHeight >= room * 3 && above > room * 2) return;
    if (bubblesFromId() == null) setBubblesFromId(props.messages[i]!.id);
    setFromId(props.messages[Math.max(0, i - BATCH)]!.id);
  };
  createEffect(on([shown, fromIdx], () => queueMicrotask(older)));
  /** Shown once: from then on, a message that comes in slides in. */
  const [live, setLive] = createSignal(false);
  const settle = setTimeout(() => setLive(true), 600);
  onCleanup(() => clearTimeout(settle));

  // ---- the box
  const [draft, setDraft] = createSignal('');
  // Files to send with the reply: from the paperclip, or dropped on the chat. Over the limit
  // most servers take, it says so and doesn't send.
  const [files, setFiles] = createSignal<FileInfo[]>([]);
  const addFiles = (fs: FileInfo[]) => {
    const fresh = fs.filter((f) => !files().some((x) => x.path === f.path));
    if (fresh.length) setFiles([...files(), ...fresh]);
    box?.focus();
  };
  const filesBytes = () => files().reduce((n, f) => n + f.size, 0);
  const tooLarge = () => filesBytes() > GMAIL_LIMIT;
  // Pictures pasted into the box (a screenshot, a picture copied from a page): in the reply under
  // its text, as the compose window puts a pasted one in the message (not attached).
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
  // Held from the first thing written to the box until it's empty again (sent, or cleared).
  createEffect(
    on(
      () => !!draft().trim() || files().length > 0 || pics().length > 0,
      (writing) => setHeld(writing ? (untrack(newest)?.id ?? null) : null),
    ),
  );
  const canSend = () => (!!draft().trim() || files().length > 0 || pics().length > 0) && !tooLarge() && !busy();
  const [dropping, setDropping] = createSignal(false);
  // The emoji picker, over the box: a pick goes in where the cursor was; a click outside or Esc
  // closes it, back in the box.
  const [emojiOpen, setEmojiOpen] = createSignal(false);
  let emojiEl: HTMLDivElement | undefined;
  const closeEmoji = () => {
    setEmojiOpen(false);
    box.focus();
  };
  createEffect(() => {
    if (!emojiOpen()) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      if (!emojiEl?.contains(t) && !t.closest?.('.chat-emoji')) setEmojiOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeEmoji();
      }
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    });
  });
  const insertEmoji = (e: string) => {
    box.setRangeText(e, box.selectionStart, box.selectionEnd, 'end');
    setDraft(box.value);
    closeEmoji();
  };

  // ---- reactions (#131): React on a bubble's menu, a row of emoji over it (the picker for more)
  const [reacting, setReacting] = createSignal<{ m: MessageSummary; x: number; top: number; bottom: number; right: boolean; more: boolean } | null>(null);
  let reactEl: HTMLDivElement | undefined;
  createEffect(() => {
    if (!reacting()) return;
    const onDown = (e: MouseEvent) => {
      if (!reactEl?.contains(e.target as Node)) setReacting(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setReacting(null);
      }
    };
    const onMove = () => setReacting(null);
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    scrollEl.addEventListener('scroll', onMove);
    onCleanup(() => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      scrollEl.removeEventListener('scroll', onMove);
    });
  });
  /** React is offered where Gmail says reactions belong: not on a message to more than 20. */
  const canReact = (m: MessageSummary) => !m.sending && !m.sendFailed && (m.to?.length ?? 0) < 20;
  function openReact(m: MessageSummary, bubble: HTMLElement) {
    const r = bubble.getBoundingClientRect();
    const right = mine(m);
    setReacting({ m, x: right ? window.innerWidth - r.right : r.left, top: r.top, bottom: r.bottom, right, more: false });
  }
  /** Where the row (or the picker) goes: over the bubble, else under it, inside the window. */
  const reactTop = (r: { top: number; bottom: number; more: boolean }) => {
    const h = r.more ? 400 : 44;
    const above = r.top - h - 6;
    const y = above >= 8 ? above : r.bottom + 6;
    return Math.max(8, Math.min(y, window.innerHeight - h - 8));
  };
  /** Send a reaction: a reply in Gmail's format, the bubble quoted over it as a reply to a chosen
   *  bubble has it (the core puts the emoji under it), with Undo as for any message. Its copy in
   *  Sent shows it on the bubble. */
  async function react(m: MessageSummary, emoji: string) {
    setReacting(null);
    try {
      const quote = quoteOf(shown().get(m.id)?.text ?? '');
      const q = await sendReplyNow(m.id, people() > 1, quote ? `<blockquote style="${QUOTE_STYLE}">${quote}</blockquote>` : '', [], null, emoji);
      props.onSent();
      sendingToast(q.id, q.sendAt, () => props.onSent());
    } catch (e) {
      showToast({ kind: 'error', text: errorMessage(e) });
    }
  }
  const [busy, setBusy] = createSignal(false);
  let box!: HTMLTextAreaElement;
  /** The box as tall as its text (up to about seven lines, then it scrolls). */
  const grow = () => {
    box.style.height = 'auto';
    const borders = box.offsetHeight - box.clientHeight;
    const want = box.scrollHeight + borders;
    box.style.height = `${Math.min(want, 160)}px`;
    box.style.overflowY = want > 160 ? 'auto' : 'hidden';
  };
  createEffect(on(draft, () => queueMicrotask(grow)));

  // Each line a paragraph, as Enter makes one in the compose window: the reply looks the same
  // wherever it's read (blank lines in between add nothing).
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = (text: string) =>
    text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((p) => `<p>${esc(p)}</p>`)
      .join('');

  /** What a reply quotes: the bubble it answers, as shown (no pictures), not the whole message
   *  with the history quoted under it. Lines marked with ">" as a quote within it. */
  const quoteOf = (text: string) =>
    text
      .split(/\n\s*\n/)
      .map((p) => p.split('\n').filter((l) => l.trim() && !PICTURE.test(l.trim())))
      .filter((ls) => ls.length)
      .map((ls) => {
        const q = ls.every((l) => /^\s*>/.test(l));
        const body = ls.map((l) => esc((q ? l.replace(/^\s*>\s?/, '') : l).trim())).join('<br>');
        return q ? `<blockquote style="${QUOTE_STYLE}"><p>${body}</p></blockquote>` : `<p>${body}</p>`;
      })
      .join('');

  async function send() {
    const text = draft();
    const sending = files();
    const pasted = pics();
    const to = replyTo();
    const chosen = answered();
    if (!canSend() || !to) return;
    setBusy(true);
    try {
      const pictures = pasted.map((p) => `<p><img src="${p.src}" width="${p.width}" height="${p.height}"></p>`).join('');
      // A bubble chosen (Reply on it): what of it is answered goes over the answer, as a quote,
      // and nothing under it; so every mail program, and the chat on both sides, shows what it's
      // for. Else the bubble answered is quoted under it, as replies are.
      const q = chosen
        ? await sendReplyNow(to.id, people() > 1, `<blockquote style="${QUOTE_STYLE}">${quoteOf(chosen.text)}</blockquote>${html(text)}${pictures}`, sending, null)
        : await sendReplyNow(to.id, people() > 1, html(text) + pictures, sending, quoteOf(shown().get(to.id)?.text ?? '') || undefined);
      setDraft('');
      setFiles([]);
      setPics([]);
      setAnswering(null);
      stick = true;
      props.onSent();
      // Undo: what was written, and the files, come back into the box (unless something else
      // is in it now).
      sendingToast(q.id, q.sendAt, () => {
        if (!draft().trim() && !files().length && !pics().length) {
          setDraft(text);
          setFiles(sending);
          setPics(pasted);
          if (!answering()) setAnswering(chosen);
          // What it answered, as when it was written (not what has come in since).
          if (!chosen) setHeld(to.id);
        }
        props.onSent();
        box?.focus();
      });
    } catch (e) {
      showToast({ kind: 'error', text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  let chatEl!: HTMLDivElement;
  onMount(() => onCleanup(onFileDropOn(chatEl, setDropping, addFiles)));

  return (
    <div class="chat" classList={{ dropping: dropping() }} ref={chatEl} data-drop={t('composer.dropFiles')}>
      <div
        class="chat-scroll"
        ref={(el) => {
          scrollEl = el;
          props.ref?.(el);
          // (The pane changing height, as the box grows, keeps the newest in sight too.)
          ro.observe(el);
        }}
        tabIndex={-1}
        onScroll={onScroll}
      >
        <div
          class="chat-log"
          classList={{ live: live() }}
          ref={(el) => {
            inner = el;
            ro.observe(inner);
          }}
        >
          {/* Each run by its first message, its bubbles by message: a bubble stays as runs come in
              above it or its run grows. */}
          <For each={runKeys()}>
            {(key) => {
              const run = () => runById().get(key) ?? [];
              return (
              <>
                <Show when={at(run()[0]!.id).day}>
                  {(label) => (
                    <div class="chat-day" role="separator">
                      <span>{label()}</span>
                    </div>
                  )}
                </Show>
                <div class="chat-run" classList={{ mine: mine(run()[0]!) }}>
                  <For each={run()}>
                    {(m) => (
                      <Bubble
                        m={m}
                        mine={mine(m)}
                        first={at(m.id).first}
                        last={at(m.id).last}
                        group={people() > 1}
                        shown={shown().get(m.id)}
                        where={whereOf(m)}
                        actions={{ ...props.actions(m), onReply: () => answer(m.id, shown().get(m.id)?.text ?? '') }}
                        onAct={holdPlace}
                        onReply={(text) => answer(m.id, text)}
                        cameIn={cameIn.has(m.id)}
                        reactions={reactionsOn().get(m.id) ?? []}
                        revealed={revealed().has(m.id)}
                        onReactions={(badge) => {
                          holdPlace(badge);
                          const next = new Set(revealed());
                          if (!next.delete(m.id)) next.add(m.id);
                          setRevealed(next);
                        }}
                        isMine={mine}
                        onReact={canReact(m) ? (bubble) => openReact(m, bubble) : undefined}
                        onText={(full) => setTexts(m.id, full)}
                      />
                    )}
                  </For>
                </div>
              </>
              );
            }}
          </For>
          {/* What isn't a bubble (a reaction), read all the same: its text, and its body fetched. */}
          <For each={props.messages.slice(fromIdx()).filter(hidden)}>{(m) => <Unseen m={m} onText={(full) => setTexts(m.id, full)} />}</For>
          {/* What the bubbles are compared with, older than them: read, not shown (nor marked read). */}
          <For each={comparedOnly()}>{(m) => <Unseen m={m} unseen onText={(full) => setTexts(m.id, full)} />}</For>
          {/* Older ones being read, not shown until they all are (nor marked read till then). */}
          <For each={props.messages.slice(fromIdx(), bubblesFrom()).filter((m) => !hidden(m))}>{(m) => <Unseen m={m} unseen onText={(full) => setTexts(m.id, full)} />}</For>
        </div>
      </div>
      {/* React: a row of emoji over the bubble, + for the picker. */}
      <Show when={reacting()}>
        {(r) => (
          <div
            class="chat-react-pop"
            ref={(el) => (reactEl = el)}
            role="dialog"
            aria-label={t('chat.react')}
            style={{ top: `${reactTop(r())}px`, [r().right ? 'right' : 'left']: `${r().x}px` }}
          >
            <Show
              when={r().more}
              fallback={
                <div class="chat-react-row">
                  <For each={QUICK_REACTIONS}>
                    {(e) => (
                      <button type="button" class="chat-react-pick" aria-label={e} onClick={() => void react(r().m, e)}>
                        {e}
                      </button>
                    )}
                  </For>
                  <button
                    type="button"
                    class="chat-react-pick chat-react-more"
                    title={t('chat.reactMore')}
                    aria-label={t('chat.reactMore')}
                    onClick={() => setReacting({ ...r(), more: true })}
                  >
                    <SmileIcon size={18} />
                  </button>
                </div>
              }
            >
              <EmojiPicker onPick={(e) => void react(r().m, e)} />
            </Show>
          </div>
        )}
      </Show>
      {/* The bubble (or the part of it) the reply answers, over the box, with × to answer the
          newest again. */}
      <Show when={answered()}>
        {(a) => (
          <div class="chat-files chat-answering" aria-label={t('chat.answering', { name: replyTo() ? (firstName(replyTo()!) ?? '') : '' })}>
            <span class="chat-answer">
              <span class="chat-answer-text">{a().text.replace(/\n\s*\n/g, '\n')}</span>
              <button type="button" class="addr-x" aria-label={t('chat.stopAnswering')} title={t('chat.stopAnswering')} onClick={() => setAnswering(null)}>
                <CloseIcon size={9} />
              </button>
            </span>
          </div>
        )}
      </Show>
      {/* The files going with the reply, over the box (their size; over the limit, said so). */}
      <Show when={files().length > 0 || pics().length > 0}>
        <div class="chat-files" aria-label={t('composer.attachments')}>
          <For each={pics()}>
            {(p) => (
              <span class="chat-pasted">
                <img src={p.src} alt="" />
                <button type="button" class="addr-x" aria-label={t('composer.remove')} title={t('composer.remove')} onClick={() => setPics(pics().filter((x) => x !== p))}>
                  <CloseIcon size={9} />
                </button>
              </span>
            )}
          </For>
          <For each={files()}>
            {(f) => (
              <span class="cmp-att" title={f.path}>
                <PaperclipIcon size={12} />
                <span class="cmp-att-name">{f.name}</span>
                <span class="cmp-att-size">{fmtSize(f.size)}</span>
                <button
                  type="button"
                  class="addr-x"
                  aria-label={t('composer.removeNamed', { name: f.name })}
                  title={t('composer.remove')}
                  onClick={() => setFiles(files().filter((x) => x.path !== f.path))}
                >
                  <CloseIcon size={9} />
                </button>
              </span>
            )}
          </For>
          <Show when={tooLarge()}>
            <span class="chat-too-large" role="alert">
              {t('composer.tooLarge', { size: fmtSize(filesBytes()) })}
            </span>
          </Show>
        </div>
      </Show>
      <form
        class="chat-box"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <Show when={account()}>
          {(a) => (
            <span
              class="chat-me rail-letter"
              classList={{ 'has-logo': !!accountLogo(a().id) }}
              style={{ background: accountLogo(a().id) ? '#fff' : accountMark(a()).color }}
              role="img"
              aria-label={t('chat.from', { account: accountTitle(a()) })}
              title={t('chat.from', { account: accountTitle(a()) })}
            >
              <Show when={accountLogo(a().id)} fallback={accountMark(a()).letter}>
                {(src) => <img src={src()} alt="" draggable={false} />}
              </Show>
            </span>
          )}
        </Show>
        {/* The field: the text and, inside its border, the emoji button. */}
        <div class="chat-field">
          <textarea
            ref={box}
            rows={1}
            value={draft()}
            placeholder={replyTo() ? (people() > 1 && !answered() ? t('chat.replyAll') : t('chat.replyTo', { name: firstName(replyTo()!) ?? '' })) : ''}
            aria-label={t('chat.box')}
            onInput={(e) => setDraft(e.currentTarget.value)}
            onPaste={onPaste}
            onKeyDown={(e) => {
              // Enter sends; Shift+Enter is a new line. (Not while an input method is composing.)
              if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing) {
                e.preventDefault();
                void send();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                // First the bubble being answered goes; then the box is left.
                if (answered()) setAnswering(null);
                else scrollEl.focus({ preventScroll: true });
              }
            }}
          />
          <button
            type="button"
            class="chat-emoji-btn chat-attach-btn"
            title={t('composer.toolbar.attach')}
            aria-label={t('composer.toolbar.attach')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void pickFiles().then(addFiles)}
          >
            <PaperclipIcon size={17} />
          </button>
          <span class="chat-emoji">
            <button
              type="button"
              class="chat-emoji-btn"
              classList={{ on: emojiOpen() }}
              title={t('composer.toolbar.emoji')}
              aria-label={t('composer.toolbar.emoji')}
              aria-haspopup="dialog"
              aria-expanded={emojiOpen()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => (emojiOpen() ? closeEmoji() : setEmojiOpen(true))}
            >
              <SmileIcon size={18} />
            </button>
            <Show when={emojiOpen()}>
              <EmojiPicker ref={(el) => (emojiEl = el)} onPick={insertEmoji} />
            </Show>
          </span>
        </div>
        <button class="chat-send" type="submit" disabled={!canSend()} title={t('chat.send')} aria-label={t('chat.send')}>
          <ArrowUpIcon size={16} />
        </button>
      </form>
    </div>
  );
}

/** One message as a bubble: theirs on the left (with an avatar at the end of their group, and
 *  their name over it when more than one other person writes), the user's own on the right. */
function Bubble(props: {
  m: MessageSummary;
  mine: boolean;
  first: boolean;
  last: boolean;
  group: boolean;
  shown: Shown | undefined;
  where: Where | null;
  actions: ActionTarget;
  /** One of its actions was chosen: its bubble is kept in place. */
  onAct: (bubble: HTMLElement) => void;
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
}) {
  const id = props.m.id;
  const body = createMessageBody(id);
  const [whole, setWhole] = createSignal(false);
  createEffect(() => {
    const s = body.shown();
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
  const attachments = () => body.shown()?.d.attachments ?? [];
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

  return (
    <div class="chat-row" classList={{ mine: props.mine, first: props.first, last: props.last, 'came-in': props.cameIn }} data-mid={id}>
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
            classList={{ loading: !props.shown, whole: whole() }}
            title={longDate(props.m.date)}
            onContextMenu={(e) => {
              // The menu a card's body has: copy, a link's, a picture's, Show source. Copy is
              // there without a selection too, for the bubble's whole text (not its folder's mark).
              e.preventDefault();
              const shownText = [...e.currentTarget.children]
                .filter((c) => !c.classList.contains('chat-where'))
                .map((c) => (c as HTMLElement).innerText)
                .join('\n')
                .trim();
              // Reply: to the part selected, when it's in this bubble; else to all it shows.
              const sel = document.getSelection();
              const bubble = e.currentTarget;
              const part = sel && !sel.isCollapsed && bubble.contains(sel.anchorNode) && bubble.contains(sel.focusNode) ? sel.toString().trim() : '';
              const text = part || shownText;
              const first = text ? [{ label: t('chat.reply'), run: () => props.onReply(text) }] : [];
              const react = props.onReact;
              if (react) first.push({ label: t('chat.react'), run: () => react(bubble) });
              bodyMenu(e, id, shownText, first);
            }}
          >
            <Show when={props.shown} fallback={<div class="chat-skel" aria-hidden="true" />}>
              {(s) => <BubbleText text={whole() ? s().full : s().text} />}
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
          {/* Theirs: the message's own actions, as on its card, on hover, beside it, over nothing.
              Not the user's own: archiving one of those may do nothing (Gmail: only in Sent). */}
          <Show when={!props.mine}>
            <span
              class="chat-acts"
              onPointerDown={(e) => {
                const b = e.currentTarget.closest<HTMLElement>('.chat-line')?.querySelector<HTMLElement>('.chat-bubble');
                if (b) props.onAct(b);
              }}
            >
              <CardActions target={props.actions} />
            </span>
          </Show>
          {/* Its reactions: over its bottom outer corner, past its side, taking no room (one
              coming in moves nothing); an emoji each, how many when more than one, whose on
              hover, the user's own outlined. Clicked, they're shown as messages too. */}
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
        </div>
        <Show when={attachments().length > 0}>
          <div class="chat-att">
            <AttachmentChips messageId={id} list={attachments()} />
          </div>
        </Show>
        <Show when={props.last || props.m.sending || props.m.sendFailed}>
          <div class="chat-meta">
            <SendState m={props.m} class="chat-time" fallback={<time class="chat-time" dateTime={new Date(props.m.date * 1000).toISOString()}>{timeOfDay(props.m.date)}</time>} />
          </div>
        </Show>
      </div>
    </div>
  );
}
