import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from 'solid-js';
import { createStore } from 'solid-js/store';
import { api, errorMessage, type Attachment, type FileInfo, type MessageSummary } from '../api';
import { fencedParts, inCodeBlock } from '../lib/textParts';
import { PICTURE, codeParts, commonTail, editText, formatHtml, formatMarks, marksFormat, mayBeReaction, newText, reactionEmoji, readsAsEdit, toggleMark, unformatted, withoutSignOff, withoutTail } from '../lib/chat';
import { chatEnter, chatSends, GMAIL_LIMIT, QUOTE_STYLE, letGoChatDraft, reopen, saveChatDraft, sendingToast, sendReplyNow, undoSeconds, type ChatBox, type ComposeState } from '../lib/compose';
import { MOD } from '../lib/shortcuts';
import { onFileDropOn, pickFiles } from '../lib/windows';
import { pastedPictures, scalePicture } from '../lib/pictures';
import { dayLabel, fmtSize } from '../lib/format';
import { accountMark, accounts, accountTitle, folderById } from '../state';
import { accountLogo } from '../lib/accountLogos';
import { t } from '../locales';
import { showToast } from './Toast';
import { ArrowUpIcon, CloseIcon, PaperclipIcon, SmileIcon } from './Icons';
import { EmojiPicker } from './EmojiPicker';
import { useRowMenu, type ActionTarget } from './Actions';
import { htmlText, ownText, PictureView } from './ChatText';
import { Bubble, Unseen, type Shown, type Where } from './ChatBubble';

// A conversation as a chat (#131): the same messages, drawn as bubbles with only what each one
// adds, and a box at the bottom that sends an ordinary reply. Nothing about the mail changes:
// it's how this conversation is shown, marked with a keyword on one of its messages
// (`Core::set_chat`) so every device shows it so, and Chats lists it; where the server keeps no
// keywords, remembered on this computer.


type Me = { name: string; email: string } | undefined;

/** The keys that format the selection in the box (#173), with ⌘ / Ctrl (X with Shift too). */
const FORMAT_KEYS: Record<string, 'b' | 'i' | 's' | undefined> = { b: 'b', i: 'i', x: 's' };

/** The emoji a reaction offers first (#131); + opens the picker for any other. */
const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

/** Each chat's box kept as a draft (#164), by conversation: its draft's id, and the save under
 *  way, so a chat opened again while the last one is still being saved waits for it. */
const keptDrafts = new Map<number, { id: number | null; saving: Promise<void> }>();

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
  /** The conversation's drafts written here, newest first: the chat's own is put back in the
   *  box (#164). */
  draftIds?: number[];
  ref?: (el: HTMLElement) => void;
}) {
  /** Each message's whole text, once its body is in. */
  const [texts, setTexts] = createStore<Record<number, string>>({});
  /** What's being sent, before its copy is in (see addPending). */
  type Pending = { m: MessageSummary; text: string; files: Attachment[]; known: Set<number>; real: number | null };
  const [pending, setPending] = createSignal<Pending[]>([]);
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
    for (const p of pending()) out.set(p.m.id, { text: p.text, full: p.text, cut: false });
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
      if (on == null || (index.get(on) ?? i) >= i || out.has(on) || m.edits != null) return;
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
  // ---- edits (#149): not bubbles of their own; the message edited shows its newest text, marked
  // "edited", the earlier ones a click away (the core says which count: the sender's own).
  /** Each message's edits here, oldest first. */
  const editsOn = createMemo(() => {
    const out = new Map<number, MessageSummary[]>();
    for (const m of [...props.messages].sort((a, b) => a.date - b.date || a.id - b.id))
      if (m.edits != null) out.set(m.edits, [...(out.get(m.edits) ?? []), m]);
    return out;
  });
  /** Edits being sent, shown at once on the message they edit, until their copy's text is in. */
  const [editsSent, setEditsSent] = createSignal<{ key: number; on: number; text: string; known: Set<number> }[]>([]);
  createEffect(() => {
    const s = shown();
    const sent = editsSent();
    const done = sent.filter((x) => (editsOn().get(x.on) ?? []).some((e) => !x.known.has(e.id) && s.has(e.id)));
    if (done.length) setEditsSent(sent.filter((x) => !done.includes(x)));
  });
  /** A message's versions, oldest first (with their dates): its own text, then each edit's; null
   *  until its text is in. */
  const versionsOf = (m: MessageSummary) => {
    const first = shown().get(m.id);
    if (!first) return null;
    const out = [{ text: first.text, date: m.date }];
    for (const e of editsOn().get(m.id) ?? []) {
      // (One the server refused isn't: its bubble says so, with Edit.)
      if (e.sendFailed) continue;
      const s = shown().get(e.id);
      const text = s ? editText(ownText(s.text)) : '';
      if (text) out.push({ text, date: e.date });
    }
    const sending = editsSent().filter((x) => x.on === m.id);
    if (sending.length) out.push({ text: sending[sending.length - 1]!.text, date: Math.floor(Date.now() / 1000) });
    return out;
  };
  /** What a bubble shows: its newest version, once edited. Its caret shows that edit's message
   *  whole (what it quotes, a signature), as another bubble's does; nothing while it's being sent. */
  const shownOf = (m: MessageSummary): Shown | undefined => {
    const v = versionsOf(m);
    if (!v || v.length < 2) return shown().get(m.id);
    const text = v[v.length - 1]!.text;
    const sending = editsSent().some((x) => x.on === m.id);
    const last = sending
      ? undefined
      : (editsOn().get(m.id) ?? []).filter((e) => !e.sendFailed && editText(ownText(shown().get(e.id)?.text ?? ''))).pop();
    const full = (last && shown().get(last.id)?.full) || text;
    return { text, full, cut: full.trim() !== text };
  };
  /** Bubbles whose reactions are shown as messages too (their badge clicked). */
  const [revealed, setRevealed] = createSignal(new Set<number>());
  /** Each message here, by id. */
  const byId = createMemo(() => new Map(props.messages.map((m) => [m.id, m])));
  /** A reply to a message from the same sender whose body wasn't stored when the list was read:
   *  it may be an edit (#149), which the core knows only once the body is (and the list is read
   *  again), so it isn't shown as a bubble of its own and then go. */
  const mayBeEdit = (m: MessageSummary) => {
    if (m.hasBody || m.edits != null || m.repliesTo == null || m.repliesTo === m.id) return false;
    const on = byId().get(m.repliesTo);
    return on != null && on.fromAddr.toLowerCase() === m.fromAddr.toLowerCase();
  };
  /** Messages that came in while the chat is open, and those that may be edits when it opens,
   *  until their body is in (at most a few seconds): one may turn out to be a reaction or an
   *  edit, so it isn't shown as a bubble first. */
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
          const fresh = (seen ? list.filter((m) => !seen!.has(m.id) && !m.hasBody) : list.filter(mayBeEdit)).map((m) => m.id);
          seen = new Set(list.map((m) => m.id));
          if (!fresh.length) return;
          setArriving(new Set([...arriving(), ...fresh]));
          setTimeout(() => setArriving(new Set([...arriving()].filter((id) => !fresh.includes(id)))), 5000);
        },
      ),
    );
  }
  // ---- what's being sent: a bubble at once, as it will be (greyed, "Sending…"), while the core
  // queues it (that can wait for it a moment). Its copy in Sent takes its place once that copy's
  // text is in, so the bubble neither blanks nor moves.
  let pendingSeq = 0;
  /** Copies that took a stand-in's place: they don't slide in again. */
  const replaced = new Set<number>();
  function addPending(to: MessageSummary, body: string, files: FileInfo[]): number {
    const id = -++pendingSeq;
    const minesNow = props.messages.filter(mine);
    const m: MessageSummary = {
      ...to,
      id,
      // Where the user's own are (Sent), so it's theirs and says nothing about where it is.
      folderId: minesNow[minesNow.length - 1]?.folderId ?? props.here,
      fromName: props.me?.name ?? '',
      fromAddr: props.me?.email ?? '',
      date: Math.floor(Date.now() / 1000),
      unread: false,
      sending: true,
      sendFailed: false,
      repliesTo: to.id,
      hasBody: true,
    };
    const image = (n: string) => /\.(png|jpe?g|gif|webp)$/i.exec(n)?.[1]?.toLowerCase().replace('jpg', 'jpeg');
    const atts = files.map((f, index) => ({ index, name: f.name, mime: image(f.name) ? `image/${image(f.name)}` : 'application/octet-stream', size: f.size, downloaded: true }) as Attachment);
    cameIn.add(id);
    setPending([...pending(), { m, text: newText(htmlText(body), []).text, files: atts, known: new Set(minesNow.map((x) => x.id)), real: null }]);
    return id;
  }
  const dropPending = (id: number) => setPending(pending().filter((p) => p.m.id !== id));
  // ---- sends that can still be taken back: Undo on the bubble (beside a reply's "Sending…", or
  // by the reaction on the bubble reacted to), not in a toast over the box. `on`: the bubble (a
  // reply's stand-in, until its copy in Sent, `real`, takes its place); `away`: what Undo does
  // once the chat is closed, where a toast offers it for the time left. A reply's Undo is there
  // with its bubble, before the core has queued it (`qid` null: that can wait a moment behind
  // other reads): taken back then, it's canceled as soon as it's queued (`early`), and never goes.
  type Undoable = { key: number; qid: number | null; sendAt: number; on: number; real: number | null; react: boolean; edit?: boolean; undone: () => void; away: (draft: unknown) => void };
  const [undoable, setUndoable] = createSignal<Undoable[]>([]);
  const forget = (key: number) => setUndoable(undoable().filter((u) => u.key !== key));
  /** Replies taken back before they were queued, by key. */
  const early = new Set<number>();
  let closed = false;
  function offerUndo(u: Undoable) {
    // As the toast: none for a send with (next to) no wait.
    if (u.sendAt - Date.now() < 1000) return;
    // (Its copy may be in already.)
    setUndoable([...undoable(), { ...u, real: u.real ?? pending().find((p) => p.m.id === u.on)?.real ?? null }]);
    if (u.qid != null) setTimeout(() => forget(u.key), u.sendAt - Date.now());
  }
  /** The reply offered as `key` is queued: Undo cancels it, until it goes. */
  function queued(key: number, qid: number, sendAt: number) {
    if (!undoable().some((u) => u.key === key)) return;
    if (sendAt - Date.now() < 1000) return forget(key);
    setUndoable(undoable().map((u) => (u.key === key ? { ...u, qid, sendAt } : u)));
    setTimeout(() => forget(key), sendAt - Date.now());
  }
  function undo(u: Undoable) {
    forget(u.key);
    if (u.qid == null) {
      early.add(u.key);
      u.undone();
      return;
    }
    void api.cancelSend(u.qid).then(u.undone, (e) => showToast({ kind: 'error', text: errorMessage(e) }));
  }
  /** A reply whose copy turned out to be a reaction (only an emoji): the bubble it's shown on. */
  const reactsOn = (u: Undoable) => (u.real != null ? (reactions().get(u.real)?.on ?? null) : null);
  /** Undo for a reply's bubble `id` (its stand-in or its copy). */
  const replyUndo = (id: number) => undoable().find((u) => !u.react && !u.edit && reactsOn(u) == null && (u.on === id || u.real === id));
  /** Undo beside "edited" on bubble `id`: its edit being sent (#149); the newest, the one shown,
   *  when it was edited again within the time to undo. */
  const editUndo = (id: number) => [...undoable()].reverse().find((u) => u.edit && u.on === id);
  /** Undo beside the reactions on bubble `id`: one sent from its menu, or a reply of only an emoji. */
  const reactUndo = (id: number) => undoable().find((u) => (u.react ? u.on === id : reactsOn(u) === id));
  onCleanup(() => {
    closed = true;
    for (const u of undoable()) if (u.qid != null) sendingToast(u.qid, u.sendAt, u.away);
  });
  // ---- how a send ends, on its bubble while the chat is open: "Sending…" becomes its time, so no
  // "Sent" toast; refused, "Couldn't send" and why, with Edit (its text back in the box), in place
  // of the toast over the box. Closed, the chat lets go of them, and the toasts say it.
  const claimed = new Set<number>();
  /** Stand-ins' copies in Sent (see the effect that finds them), for a failure after it's gone. */
  const realOf = new Map<number, number>();
  type Failed = { on: number; message: string; edit: () => void };
  const [failed, setFailed] = createSignal<Failed[]>([]);
  function claim(qid: number, onFailed: ((message: string | null) => void) | null) {
    claimed.add(qid);
    chatSends.set(qid, onFailed);
  }
  onCleanup(() => {
    for (const qid of claimed) chatSends.delete(qid);
  });
  const failedOn = (id: number) => failed().find((f) => f.on === id || realOf.get(f.on) === id);
  // Its copy in Sent: the user's newest not there when it was sent. Hidden (its body read) until
  // its text is in; then it's shown, where its stand-in was, without sliding in again.
  createEffect(
    on(
      () => props.messages,
      (msgs) => {
        const ps = untrack(pending);
        if (!ps.some((p) => p.real == null)) return;
        const taken = new Set(ps.map((p) => p.real));
        let changed = false;
        const next = ps.map((p) => {
          if (p.real != null) return p;
          // (Not an edit sent meanwhile, #149: that's no bubble.)
          const real = msgs.find((m) => m.id > 0 && mine(m) && m.edits == null && !p.known.has(m.id) && !taken.has(m.id));
          if (!real) return p;
          taken.add(real.id);
          replaced.add(real.id);
          realOf.set(p.m.id, real.id);
          changed = true;
          return { ...p, real: real.id };
        });
        if (changed) {
          setPending(next);
          setUndoable(untrack(undoable).map((u) => (u.real == null ? { ...u, real: next.find((p) => p.m.id === u.on)?.real ?? null } : u)));
        }
      },
    ),
  );
  createEffect(() => {
    const s = shown();
    const ps = pending();
    if (ps.some((p) => p.real != null && s.has(p.real))) setPending(ps.filter((p) => p.real == null || !s.has(p.real)));
  });
  /** Not a bubble: a reaction (unless its bubble's are shown), or an edit; and, until that's
   *  known, a message just come in without its body, or one whose first words are emoji while
   *  its text is read, so a reaction doesn't show as a bubble and then go; and one that may be
   *  an edit while its text is read, then, if that reads as one, until the core has said. */
  const hidden = (m: MessageSummary) => {
    if (pending().some((p) => p.real === m.id)) return true;
    if (m.edits != null) return true;
    if (mayBeEdit(m)) {
      const s = shown().get(m.id);
      if (s && readsAsEdit(ownText(s.text))) return true;
    }
    const r = reactions().get(m.id);
    if (r) return !revealed().has(r.on);
    if (!m.hasBody && arriving().has(m.id)) return true;
    return !shown().has(m.id) && mayBeReaction(m.snippet);
  };
  /** The messages shown as bubbles, and those being sent. */
  const list = createMemo(() => [...props.messages.slice(bubblesFrom()).filter((m) => !hidden(m)), ...pending().map((p) => p.m)]);

  const people = createMemo(() => new Set(props.messages.filter((m) => !mine(m) && !reactions().has(m.id) && m.edits == null).map((m) => m.fromAddr.toLowerCase())).size);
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
    if (editing()) stopEdit();
    setAnswering({ id, text: ownText(text).trim() });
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
    tidySoon();
    if (top - reserve < scrollEl.clientHeight * 2) older();
  };
  // Room over the bubbles for the older messages not shown yet (`chat-before`, drawn as faint
  // bubbles): their number times the bubbles' height so far, set while the chat is at its
  // newest, where it moves nothing in sight. As they come in above, and as anything above what's
  // in sight changes height, the room gives or takes the difference, so nothing in sight moves
  // and the scroll position isn't set: WebKitGTK stops a flick where it's set, which made
  // scrolling back through a long chat stop at every few messages. It's set only when the room
  // runs out (more came than was kept), and to take away what's left once all are in, a moment
  // after scrolling stops, when that moves nothing either.
  let reserveEl: HTMLDivElement | undefined;
  let reserve = 0;
  const setReserve = (px: number) => {
    reserve = Math.max(0, px);
    if (reserveEl) reserveEl.style.height = `${reserve}px`;
  };
  const estimate = () => {
    const n = props.messages.slice(0, bubblesFrom()).filter((m) => !reactions().has(m.id) && m.edits == null).length;
    const rows = inner?.querySelectorAll<HTMLElement>('.chat-row');
    if (!n || !rows?.length) return 0;
    const span = rows[rows.length - 1]!.getBoundingClientRect().bottom - rows[0]!.getBoundingClientRect().top;
    // A little more than they'd take at the bubbles' height so far: running out means setting the
    // scroll, while what's left over goes once they're all in.
    return n * Math.max(48, span / rows.length) * 1.25 + 48;
  };
  let tidyTimer: ReturnType<typeof setTimeout> | undefined;
  const tidySoon = () => {
    clearTimeout(tidyTimer);
    tidyTimer = setTimeout(tidy, 250);
  };
  onCleanup(() => clearTimeout(tidyTimer));
  /** All in: what's left of the room above the view goes, so nothing in sight moves (any of it
   *  in sight stays, without its faint bubbles, till the view moves off it). */
  const tidy = () => {
    if (!scrollEl || !reserve || stick || bubblesFrom() > 0) return;
    const cut = Math.min(reserve, scrollEl.scrollTop);
    if (!cut) return;
    setReserve(reserve - cut);
    scrollTo(scrollEl.scrollTop - cut);
  };
  /** Scrolled by the chat itself: noted, so its scroll event isn't taken for the user's (the
   *  room above shrinking moves the end up, which isn't the user leaving it). */
  const scrollTo = (top: number) => {
    scrollEl.scrollTop = top;
    lastTop = scrollEl.scrollTop;
  };
  const toBottom = () => {
    if (scrollEl) scrollTo(scrollEl.scrollHeight);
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
    // The room above gives or takes it (more room only while older ones are still to come: in a
    // short chat, the bubbles sit at the bottom and move up as one comes in under them); the
    // scroll only what the room can't.
    const room = by > 0 ? Math.min(by, reserve) : bubblesFrom() > 0 ? by : 0;
    if (room) setReserve(reserve - room);
    if (Math.abs(by - room) >= 1) scrollTo(scrollEl.scrollTop + by - room);
    anchor.at = scrollEl.scrollTop;
    return true;
  };
  const ro = new ResizeObserver(() => {
    if (!keepPlace() && stick) {
      setReserve(estimate());
      toBottom();
    }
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
    if (i <= 0) return tidySoon();
    // (What the bubbles fill, and how far above what's in sight they go: not the room kept.)
    const above = (stick ? scrollEl.scrollHeight - room : scrollEl.scrollTop) - reserve;
    if (scrollEl.scrollHeight - reserve >= room * 3 && above > room * 2) return;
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
    // (An edit is text only, #149.)
    if (editing()) return;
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
    // (An edit is text only, #149.)
    if (!found.length || editing()) return;
    e.preventDefault();
    for (const f of found) {
      scalePicture(f, { max: 1600, budget: 900_000, showMax: 480 }).then(
        (p) => setPics((cur) => [...cur, p]),
        () => showToast({ kind: 'error', text: t('pictures.unreadable') }),
      );
    }
  };
  // Held from the first thing written to the box until it's empty again (sent, or cleared); a
  // draft put back brings back the one it held.
  const writing = () => !!draft().trim() || files().length > 0 || pics().length > 0;
  createEffect(on(writing, (w) => setHeld(w ? (untrack(held) ?? untrack(newest)?.id ?? null) : null)));

  // ---- editing one's own message (#149): Edit on its menu puts its text in the box, "Editing"
  // over it with × to stop; what was in the box is set aside meanwhile (not saved over its
  // draft) and back once it's sent or stopped. Text only.
  const [editing, setEditing] = createSignal<{ id: number; old: string } | null>(null);
  type Aside = { text: string; files: FileInfo[]; pics: ChatBox['pics']; answering: { id: number; text: string } | null; held: number | null };
  let aside: Aside | null = null;
  const canEdit = (m: MessageSummary) => mine(m) && m.id > 0 && !m.sending && !m.sendFailed && !!versionsOf(m);
  function startEdit(m: MessageSummary, text?: string) {
    const v = versionsOf(m);
    if (!v) return;
    if (!untrack(editing)) {
      if (saveTimer !== undefined) saveDraft();
      aside = { text: draft(), files: files(), pics: pics(), answering: untrack(answering), held: untrack(held) };
    }
    const old = v[v.length - 1]!.text;
    batch(() => {
      setEditing({ id: m.id, old });
      // Its formatting as the marks it was typed with (#173).
      setDraft(text ?? formatMarks(old));
      setFiles([]);
      setPics([]);
      setAnswering(null);
    });
    box?.focus();
    box?.setSelectionRange(box.value.length, box.value.length);
  }
  function stopEdit() {
    const a = aside;
    aside = null;
    batch(() => {
      setEditing(null);
      setDraft(a?.text ?? '');
      setFiles(a?.files ?? []);
      setPics(a?.pics ?? []);
      setAnswering(a?.answering ?? null);
      setHeld(a?.held ?? null);
    });
  }

  // ---- the box kept as a draft (#164): saved a moment after a change and when the chat closes,
  // in Drafts like any draft (Edit draft opens it in a compose window); put back in the box when
  // the chat opens again. Emptying the box deletes it, and sending sends it (the core deletes it).
  const kept = keptDrafts.get(props.threadId) ?? { id: null, saving: Promise.resolve() };
  keptDrafts.set(props.threadId, kept);
  // Saving, putting back and sending take turns in `kept.saving`, so each sees the draft as the
  // one before left it.
  /** Until the draft, if there is one, is back: nothing is saved over it. */
  let restoring = true;
  /** The box changed while it was being put back (written in, sent, a bubble chosen). */
  let changed = false;
  let sentMeanwhile = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** The chat's draft, in turn: none once a compose window has saved it (Edit draft), without
   *  its chat part, or it's gone; then it's left to that window, and the chat starts another. */
  /** The last save of the box's draft failed (its toast shown). */
  let saveFailed = false;
  async function ownDraft(): Promise<number | null> {
    if (kept.id == null) return null;
    const d = (await api.openDraft(kept.id).catch(() => null)) as ComposeState | null;
    if (!d?.chat) kept.id = null;
    return kept.id;
  }
  function saveDraft() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    // (What's in the box is an edit: the draft is what was set aside, saved as it was.)
    if (untrack(editing)) return;
    const to = untrack(replyTo);
    const chat: ChatBox = { text: draft(), pics: pics(), answering: untrack(answered), held: held() };
    const sending = files();
    const all = untrack(people) > 1;
    const r = writing() && to ? replyOf(chat.text, chat.pics, to, chat.answering) : null;
    kept.saving = kept.saving.then(async () => {
      try {
        const id = await ownDraft();
        if (r && to) kept.id = await saveChatDraft(id, to.id, all, r.body, sending, r.quote, chat);
        else if (id != null) {
          kept.id = null;
          await api.deleteDraft(id);
        }
        saveFailed = false;
      } catch (e) {
        // Once, not at each pause in typing, until a save works again.
        if (!saveFailed) showToast({ kind: 'error', text: errorMessage(e) });
        saveFailed = true;
      }
    });
  }
  createEffect(
    on(
      () => [draft(), files(), pics(), answering()],
      () => {
        if (restoring) {
          changed = true;
          return;
        }
        if (untrack(editing)) return;
        clearTimeout(saveTimer);
        saveTimer = setTimeout(saveDraft, 1500);
      },
      { defer: true },
    ),
  );
  onCleanup(() => {
    // (Changed while being put back: saved once that's done, over the draft it found.)
    if (saveTimer !== undefined || (restoring && changed)) saveDraft();
  });
  onMount(() => {
    kept.saving = kept.saving.then(async () => {
      try {
        // Its own, the newest with a chat part: one saved from a compose window since (Edit
        // draft) has none, and is left to it.
        const ids = [...new Set([...(kept.id != null ? [kept.id] : []), ...untrack(() => props.draftIds ?? [])])];
        let found: { id: number; d: ComposeState; c: ChatBox } | null = null;
        for (const id of ids) {
          const d = (await api.openDraft(id).catch(() => null)) as ComposeState | null;
          if (d?.chat) {
            found = { id, d, c: d.chat };
            break;
          }
        }
        kept.id = found?.id ?? null;
        const touched = changed;
        // What was written or sent meanwhile wins, and is saved over it below; a bubble chosen
        // meanwhile stays chosen, with the rest put back.
        const busyAside = !!aside && (!!aside.text.trim() || aside.files.length > 0 || aside.pics.length > 0);
        if (found && !closed && !sentMeanwhile && untrack(editing)) {
          // Being edited meanwhile (#149): it's what was set aside, back once that's done.
          const { d, c } = found;
          if (!busyAside) aside = { text: c.text, files: d.files ?? [], pics: c.pics, answering: aside?.answering ?? c.answering, held: c.held };
        } else if (found && !closed && !writing() && !sentMeanwhile) {
          const { d, c } = found;
          batch(() => {
            setDraft(c.text);
            setFiles(d.files ?? []);
            setPics(c.pics);
            if (!untrack(answering)) {
              setAnswering(c.answering);
              setHeld(c.held);
            }
          });
        }
        restoring = false;
        if (touched && !closed) saveDraft();
      } finally {
        restoring = false;
      }
    });
  });
  const canSend = () => (editing() ? !!draft().trim() && !files().length && !pics().length : !!draft().trim() || files().length > 0 || pics().length > 0) && !tooLarge() && !busy();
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
      const quote = quoteOf(ownText(shownOf(m)?.text ?? ''));
      const q = await sendReplyNow(m.id, people() > 1, quote ? `<blockquote style="${QUOTE_STYLE}">${quote}</blockquote>` : '', [], null, emoji);
      props.onSent();
      claim(q.id, null);
      offerUndo({ key: q.id, qid: q.id, sendAt: q.sendAt, on: m.id, real: null, react: true, undone: () => props.onSent(), away: () => {} });
    } catch (e) {
      showToast({ kind: 'error', text: errorMessage(e) });
    }
  }
  const [busy, setBusy] = createSignal(false);
  let box!: HTMLTextAreaElement;
  /** The box as tall as its text (up to about seven lines, then it scrolls). */
  const grow = () => {
    const top = scrollEl?.scrollTop;
    box.style.height = 'auto';
    const borders = box.offsetHeight - box.clientHeight;
    const want = box.scrollHeight + borders;
    box.style.height = `${Math.min(want, 160)}px`;
    box.style.overflowY = want > 160 ? 'auto' : 'hidden';
    // Measured at one line, the box made the chat over it taller for a moment, which moved the
    // chat's scroll up: it's put back (at the end while that's followed), else the chat was left
    // short of its end as lines were typed, and stopped following when a reply was sent (the
    // move taken for the user leaving the end).
    if (top == null) return;
    if (stick) toBottom();
    else scrollTo(top);
  };
  createEffect(on(draft, () => queueMicrotask(grow)));

  // Each line a paragraph, as Enter makes one in the compose window: the reply looks the same
  // wherever it's read (blank lines in between add nothing). Its marks are formatting (#173):
  // *bold*, _italic_, ~strikethrough~ and `code`. Lines between ``` lines are a code block, as
  // they are.
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const linesHtml = (text: string) =>
    text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((p) => `<p>${formatHtml(marksFormat(p), esc)}</p>`)
      .join('');
  const html = (text: string) => fencedParts(text).map((p) => (p.code ? `<pre><code>${esc(p.text)}</code></pre>` : linesHtml(p.text))).join('');

  /** What a reply quotes: the bubble it answers, as shown (no pictures), not the whole message
   *  with the history quoted under it. Lines marked with ">" as a quote within it. */
  const quoteOf = (text: string) =>
    text
      .split(/\n\s*\n/)
      .map((p) => p.split('\n').filter((l) => l.trim() && !PICTURE.test(l.trim())))
      .filter((ls) => ls.length)
      .map((ls) => {
        const q = ls.every((l) => /^\s*>/.test(l));
        if (q) return `<blockquote style="${QUOTE_STYLE}"><p>${ls.map((l) => formatHtml(l.replace(/^\s*>\s?/, '').trim(), esc)).join('<br>')}</p></blockquote>`;
        // Its code blocks as blocks, their spacing kept.
        return codeParts(ls.join('\n'))
          .map((x) => ('code' in x ? `<pre><code>${esc(x.code)}</code></pre>` : `<p>${x.text.split('\n').map((l) => formatHtml(l.trim(), esc)).join('<br>')}</p>`))
          .join('');
      })
      .join('');

  /** ⌘B / Ctrl+B, ⌘I / Ctrl+I and ⌘⇧X / Ctrl+Shift+X in the box (#173): the selection in marks,
   *  or out of them (`toggleMark`). As typing, so the box's own undo takes it back. */
  function formatSelection(el: HTMLTextAreaElement, style: 'b' | 'i' | 's') {
    const r = toggleMark(el.value, el.selectionStart, el.selectionEnd, style);
    el.setSelectionRange(r.from, r.to);
    if (!document.execCommand('insertText', false, r.insert)) {
      el.setRangeText(r.insert, r.from, r.to);
      setDraft(el.value);
    }
    el.setSelectionRange(r.start, r.end);
  }

  /** The key that sends, for the send button's name: Enter, or ⌘↵ / Ctrl+Enter when Enter
   *  starts a new line. */
  const sendKeys = () => (chatEnter() === 'send' ? 'Enter' : MOD === '⌘' ? '⌘↵' : 'Ctrl+Enter');

  /** The reply's HTML, and what it quotes under it, for what's in the box. */
  function replyOf(text: string, pasted: ChatBox['pics'], to: MessageSummary, chosen: ChatBox['answering']) {
    const pictures = pasted.map((p) => `<p><img src="${p.src}" width="${p.width}" height="${p.height}"></p>`).join('');
    // A bubble chosen (Reply on it): what of it is answered goes over the answer, as a quote,
    // and nothing under it; so every mail program, and the chat on both sides, shows what it's
    // for. Else the bubble answered is quoted under it, as replies are.
    const body = chosen ? `<blockquote style="${QUOTE_STYLE}">${quoteOf(chosen.text)}</blockquote>${html(text)}${pictures}` : html(text) + pictures;
    const quote = chosen ? null : quoteOf(ownText(shownOf(to)?.text ?? '')) || undefined;
    return { body, quote };
  }

  /** Send an edit of the user's own message (#149): a reply to it with Chat-Edit, its new text
   *  after ✏️ under a quote of the old, so other mail programs show what it corrects. Shown on
   *  the message at once, with Undo by "edited", as a reply has by "Sending…". */
  async function sendEdit() {
    const e = editing();
    const text = draft().trim();
    if (!e || !canSend()) return;
    stopEdit();
    if (text === formatMarks(e.old).trim()) return;
    const body = `<blockquote style="${QUOTE_STYLE}">${quoteOf(e.old)}</blockquote>${html(`\u270F\uFE0F ${text}`)}`;
    const key = -++pendingSeq;
    // As its copy will show it: read from the HTML sent (its paragraphs and formatting, #173).
    setEditsSent([...editsSent(), { key, on: e.id, text: htmlText(html(text)), known: new Set((editsOn().get(e.id) ?? []).map((x) => x.id)) }]);
    const dropSent = () => setEditsSent(editsSent().filter((x) => x.key !== key));
    // Taken back, or not sent: the edit is back in the box (unless something else is in it now).
    const putBack = () => {
      dropSent();
      const m = props.messages.find((x) => x.id === e.id);
      if (m && !editing() && !writing()) startEdit(m, text);
    };
    offerUndo({ key, qid: null, sendAt: Date.now() + undoSeconds() * 1000, on: e.id, real: null, react: false, edit: true, undone: () => (putBack(), props.onSent()), away: () => {} });
    try {
      const q = await sendReplyNow(e.id, people() > 1, body, [], null, undefined, null, true);
      if (early.has(key)) {
        void api.cancelSend(q.id).then(() => props.onSent(), (err) => showToast({ kind: 'error', text: errorMessage(err) }));
        return;
      }
      if (closed) return sendingToast(q.id, q.sendAt, () => {});
      props.onSent();
      // Refused by the server: on the message's bubble, why, and Edit (the edit back in the box).
      claim(q.id, (message) => {
        const f: Failed = {
          on: e.id,
          message: message ?? t('composer.unknownError'),
          edit: () => {
            setFailed(failed().filter((x) => x !== f));
            void api.cancelSend(q.id).then(
              () => (props.onSent(), putBack()),
              (err) => showToast({ kind: 'error', text: errorMessage(err) }),
            );
          },
        };
        setFailed([...failed(), f]);
      });
      queued(key, q.id, q.sendAt);
    } catch (err) {
      forget(key);
      if (early.has(key)) return;
      putBack();
      showToast({ kind: 'error', text: errorMessage(err) });
    }
  }

  async function send() {
    if (editing()) return sendEdit();
    const text = draft();
    const sending = files();
    const pasted = pics();
    const to = replyTo();
    const chosen = answered();
    if (!canSend() || !to) return;
    setBusy(true);
    const { body, quote } = replyOf(text, pasted, to, chosen);
    const stand = addPending(to, body, sending);
    // Its draft is sent with it (a save still to come isn't made).
    clearTimeout(saveTimer);
    saveTimer = undefined;
    if (restoring) sentMeanwhile = true;
    const sentDraft = kept.saving.then(async () => {
      const id = await ownDraft();
      kept.id = null;
      return id;
    });
    kept.saving = sentDraft.then(
      () => {},
      () => {},
    );
    // The box is empty at once, as in any chat (queuing the reply can wait for the core a moment);
    // what was in it comes back should it not go, or with Undo (unless something else is in it now).
    setDraft('');
    setFiles([]);
    setPics([]);
    setAnswering(null);
    stick = true;
    /** Whether it's back in the box (not if something else is in it now). */
    const putBack = () => {
      dropPending(stand);
      if (draft().trim() || files().length || pics().length) return false;
      setDraft(text);
      setFiles(sending);
      setPics(pasted);
      if (!answering()) setAnswering(chosen);
      // What it answered, as when it was written (not what has come in since).
      if (!chosen) setHeld(to.id);
      return true;
    };
    const takeBack = () => {
      putBack();
      props.onSent();
      box?.focus();
    };
    // Undo at once, with the bubble (its stand-in's id as its key until it's queued).
    offerUndo({ key: stand, qid: null, sendAt: Date.now() + undoSeconds() * 1000, on: stand, real: null, react: false, undone: takeBack, away: reopen });
    let draftId: number | null = null;
    try {
      draftId = await sentDraft;
      const q = await sendReplyNow(to.id, people() > 1, body, sending, quote, undefined, draftId);
      draftId = null;
      // Taken back while it was being queued: canceled now, so it never goes.
      if (early.has(stand)) {
        void api.cancelSend(q.id).then(() => props.onSent(), (e) => showToast({ kind: 'error', text: errorMessage(e) }));
        return;
      }
      // The chat closed meanwhile: the toast offers Undo, as for one closed after it was queued.
      if (closed) return sendingToast(q.id, q.sendAt, reopen);
      props.onSent();
      // Its copy should be in long before this: if not, it shows as it comes, as any message.
      setTimeout(() => dropPending(stand), 15000);
      claim(q.id, (message) => {
        const f: Failed = {
          on: stand,
          message: message ?? t('composer.unknownError'),
          edit: () => {
            setFailed(failed().filter((x) => x !== f));
            void api.cancelSend(q.id).then(takeBack, (e) => showToast({ kind: 'error', text: errorMessage(e) }));
          },
        };
        setFailed([...failed(), f]);
      });
      queued(stand, q.id, q.sendAt);
    } catch (e) {
      forget(stand);
      // Not sent: its draft is still there. Put back in the box, it's saved to it again (or to
      // the box's draft, if one was saved since). Something else in the box now: it stays in
      // Drafts as an ordinary draft, which the chat leaves alone.
      const unsent = draftId;
      const taken = early.has(stand);
      const back = !taken && putBack();
      if (unsent != null)
        kept.saving = kept.saving.then(async () => {
          if (!taken && !back) await letGoChatDraft(unsent).catch(() => {});
          else if (kept.id == null) kept.id = unsent;
          else if (kept.id !== unsent) await api.deleteDraft(unsent).catch(() => {});
        });
      if (taken) return;
      const why = errorMessage(e);
      showToast({ kind: 'error', text: back || unsent == null ? why : `${why} ${t('chat.unsentInDrafts')}` });
    } finally {
      setBusy(false);
    }
  }

  /** A bubble's menu (its ⋯, or right-click): the chat's own items, then its message's actions,
   *  as a row's menu in the list has them. One for all the bubbles, with its pickers. */
  const bubbleMenu = useRowMenu();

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
          ref={(el) => (inner = el)}
        >
          <div class="chat-before" classList={{ done: bubblesFrom() === 0 }} ref={(el) => (reserveEl = el)} style={{ height: `${reserve}px` }} aria-hidden="true" />
          {/* Each run by its first message, its bubbles by message: a bubble stays as runs come in
              above it or its run grows. */}
          <div class="chat-rows" ref={(el) => ro.observe(el)}>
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
                          shown={shownOf(m)}
                          edited={((v) => (v && v.length > 1 ? v.slice(0, -1) : undefined))(versionsOf(m))}
                          onEdit={canEdit(m) ? () => startEdit(m) : undefined}
                          undoEdit={((u) => (u ? () => undo(u) : undefined))(editUndo(m.id))}
                          pending={pending().find((p) => p.m.id === m.id)?.files}
                          where={whereOf(m)}
                          actions={{ ...props.actions(m), onReply: () => answer(m.id, shownOf(m)?.text ?? '') }}
                          onAct={holdPlace}
                          menu={bubbleMenu}
                          onReply={(text) => answer(m.id, text)}
                          cameIn={cameIn.has(m.id) && !replaced.has(m.id)}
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
                          undo={((u) => (u ? () => undo(u) : undefined))(replyUndo(m.id))}
                          failed={failedOn(m.id)}
                          undoReact={((u) => (u ? () => undo(u) : undefined))(reactUndo(m.id))}
                        />
                      )}
                    </For>
                  </div>
                </>
                );
              }}
            </For>
          </div>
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
      {/* Editing one's own message (#149): over the box, with × to stop (what was in the box
          comes back). */}
      <Show when={editing()}>
        <div class="chat-files chat-answering chat-editing">
          <span class="chat-answer">
            <span class="chat-answer-text">{t('chat.editing')}</span>
            <button type="button" class="addr-x" aria-label={t('chat.stopEditing')} title={t('chat.stopEditing')} onClick={() => (stopEdit(), box?.focus())}>
              <CloseIcon size={9} />
            </button>
          </span>
        </div>
      </Show>
      {/* The bubble (or the part of it) the reply answers, over the box, with × to answer the
          newest again. */}
      <Show when={answered()}>
        {(a) => (
          <div class="chat-files chat-answering" aria-label={t('chat.answering', { name: replyTo() ? (firstName(replyTo()!) ?? '') : '' })}>
            <span class="chat-answer">
              <span class="chat-answer-text">{unformatted(a().text).replace(/\n\s*\n/g, '\n')}</span>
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
        {/* The field: the text and, inside its border at the bottom right, the paperclip and emoji buttons. */}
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
              // Enter sends and Shift+Enter is a new line, or Enter is a new line (Settings ›
              // General › Sending); ⌘↵ / Ctrl+Enter sends either way. (Not while an input method
              // is composing.)
              const mod = e.metaKey || e.ctrlKey;
              // In a code block (after a ``` line not closed yet), Enter is a new line too.
              const inCode = () => inCodeBlock(e.currentTarget.value.slice(0, e.currentTarget.selectionStart));
              if (e.key === 'Enter' && !e.altKey && !e.isComposing && (mod || (chatEnter() === 'send' && !e.shiftKey && !inCode()))) {
                e.preventDefault();
                void send();
              } else if (e.key.toLowerCase() === 'z' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && !draft() && !files().length && !pics().length) {
                // The box empty (no text to undo): ⌘Z / Ctrl+Z takes back the latest send that can be.
                const u = undoable()[undoable().length - 1];
                if (u) {
                  e.preventDefault();
                  undo(u);
                }
              } else if (FORMAT_KEYS[e.key.toLowerCase()] && (MOD === '⌘' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && e.shiftKey === (e.key.toLowerCase() === 'x')) {
                e.preventDefault();
                formatSelection(e.currentTarget, FORMAT_KEYS[e.key.toLowerCase()]!);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                // First an edit stops, or the bubble being answered goes; then the box is left.
                if (editing()) stopEdit();
                else if (answered()) setAnswering(null);
                else scrollEl.focus({ preventScroll: true });
              }
            }}
          />
          <span class="chat-tools">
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
          </span>
        </div>
        <button class="chat-send" type="submit" disabled={!canSend()} title={t('chat.send', { keys: sendKeys() })} aria-label={t('chat.send', { keys: sendKeys() })}>
          <ArrowUpIcon size={16} />
        </button>
      </form>
      {bubbleMenu.pickers()}
      <PictureView />
    </div>
  );
}
