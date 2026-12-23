import type { MessageSummary } from '../api';
import { commonTail, editText, newText, ownText, reactionEmoji, withoutSignOff, withoutTail } from './chat';

// What each message of a chat (#131) says, worked out from the whole conversation: its own text,
// which message a reaction is on, and an edited message's versions. For the chat (ChatView) and
// its printout (PrintChat), so both say the same.

/** What a message shows. `full`: all of it; `cut`: something was left out. */
export interface Shown {
  text: string;
  full: string;
  cut: boolean;
}

/** Every message's text (of `list`, oldest first, from `from` on): what's new against the
 *  messages before it, then without the closing lines all of a sender's messages share (their
 *  signature, learned from what they wrote above each quote). `full`: a message's whole text,
 *  once it's in; a message waits for the texts of those before it. */
export function chatTexts(list: readonly MessageSummary[], full: (id: number) => string | undefined, from = 0): Map<number, Shown> {
  const out = new Map<number, Shown>();
  const own = new Map<number, string>();
  const bySender = new Map<string, number[]>();
  const index = new Map(list.map((m, i) => [m.id, i]));
  for (let i = from; i < list.length; i++) {
    const m = list[i]!;
    const text = full(m.id);
    if (text == null) continue;
    // Compared with the message before it and the one it replies to: what it quotes is in
    // them (each quoting those before), so the rest of the conversation needn't be read.
    const earlier: string[] = [];
    const r = m.repliesTo != null ? index.get(m.repliesTo) : undefined;
    if (r != null && r < i - 1) {
      const t = full(m.repliesTo!);
      if (t == null) continue;
      earlier.push(t);
    }
    if (i > 0) {
      const t = full(list[i - 1]!.id);
      if (t == null) continue;
      earlier.push(t);
    }
    const n = newText(text, earlier);
    out.set(m.id, { text: n.text, full: text, cut: n.cut });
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
  for (const m of list) {
    const s = out.get(m.id);
    if (!s) continue;
    const text = withoutSignOff(s.text, m.fromName);
    if (text !== s.text) out.set(m.id, { ...s, text, cut: true });
  }
  return out;
}

/** Each reaction: the earlier message here it answers (its In-Reply-To; not a reaction itself)
 *  and its emoji. One sent as a reaction (Gmail's format, RFC 9078's), or a reply that is only
 *  an emoji (one to three, its quote and signature gone), as programs without reactions send. */
export function chatReactions(list: readonly MessageSummary[], shown: ReadonlyMap<number, Shown>): Map<number, { on: number; emoji: string }> {
  const out = new Map<number, { on: number; emoji: string }>();
  const index = new Map(list.map((m, i) => [m.id, i]));
  list.forEach((m, i) => {
    const on = m.repliesTo;
    if (on == null || (index.get(on) ?? i) >= i || out.has(on) || m.edits != null) return;
    const s = shown.get(m.id);
    const emoji = m.reaction || (s ? reactionEmoji(s.text) : null);
    if (emoji) out.set(m.id, { on, emoji });
  });
  return out;
}

/** Each message's edits (#149), oldest first. */
export function chatEdits(list: readonly MessageSummary[]): Map<number, MessageSummary[]> {
  const out = new Map<number, MessageSummary[]>();
  for (const m of [...list].sort((a, b) => a.date - b.date || a.id - b.id))
    if (m.edits != null) out.set(m.edits, [...(out.get(m.edits) ?? []), m]);
  return out;
}

/** A message's versions, oldest first (with their dates): its own text, then each edit's; null
 *  until its text is in. */
export function chatVersions(m: MessageSummary, shown: ReadonlyMap<number, Shown>, edits: ReadonlyMap<number, MessageSummary[]>): { text: string; date: number }[] | null {
  const first = shown.get(m.id);
  if (!first) return null;
  const out = [{ text: first.text, date: m.date }];
  for (const e of edits.get(m.id) ?? []) {
    // (One the server refused isn't: its bubble says so, with Edit.)
    if (e.sendFailed) continue;
    const s = shown.get(e.id);
    const text = s ? editText(ownText(s.text)) : '';
    if (text) out.push({ text, date: e.date });
  }
  return out;
}
