// A conversation as a chat (#131): what's new in each message, found by comparing it with the
// messages before it in the same conversation, not by recognizing phrases. A reply's quote is
// text the conversation already has, whatever the language or the mail program that wrote it;
// a sender's signature is what their messages keep ending with.
//
// No imports: the unit tests run this as is (scripts/unit-tests.js).

/** A line as compared: without quote marks, spacing, case or formatting. */
export function normLine(line: string): string {
  return unformatted(line).replace(/^[\s>]+/, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** A picture in a message's text (an inline image, as the chat reads HTML): a line of its own,
 *  named by its content, so the same picture in two messages (a signature's logo, a quote's
 *  copy) is the same line. */
export const PICTURE = /^\u0001pic:([0-9a-z]+)\u0001$/;
export function pictureLine(src: string): string {
  // FNV-1a over the whole source: the same picture, the same name.
  let h = 0x811c9dc5;
  for (let i = 0; i < src.length; i++) h = Math.imul(h ^ src.charCodeAt(i), 0x01000193);
  return `\u0001pic:${(h >>> 0).toString(36)}${src.length.toString(36)}\u0001`;
}
const isPicture = (l: string) => PICTURE.test(l.replace(/^[\s>]+/, '').trim());

/** A line long enough that finding it in an earlier message means it was quoted. */
const SUBSTANTIAL = 20;

/** Ends a reply's own text: "On … wrote:", "Le … a écrit :", or Outlook's "From: … Subject: …"
 *  block. Told by its shape (a short line ending with a colon, or "Name: value" lines), right
 *  above what's quoted, never by its words. */
/** A rule line: "----- Original Message -----", "________________". */
const RULE = /^\s*[-_=]{2,}.{0,40}[-_=]{2,}\s*$|^\s*[-_=]{5,}\s*$/;

function attributionAbove(lines: string[], at: number): number {
  let i = at;
  while (i > 0 && !lines[i - 1]!.trim()) i--;
  // Header lines ("From: …", "Sent: …"), two to six of them, maybe under a rule.
  let h = i;
  while (h > 0 && i - h < 6 && /^\s*[^\s:>][^:>]{0,24}:\s+\S/.test(lines[h - 1]!)) h--;
  if (i - h >= 2) {
    let top = h;
    if (top > 0 && RULE.test(lines[top - 1]!)) top--;
    return top;
  }
  // A header block without colons under a rule (eM Client: "------ Original Message ------",
  // then "From "Jane" <…>", "To …", "Date …", "Subject …"): two to six short lines.
  for (let r = i, n = 0; r > 0 && n <= 6; r--) {
    const l = lines[r - 1]!;
    if (RULE.test(l)) {
      if (n >= 2) return r - 1;
      break;
    }
    if (!l.trim()) continue;
    if (l.length > 120) break;
    n++;
  }
  // "On … wrote:", on one line or broken over two.
  if (i > 0 && /:\s*$/.test(lines[i - 1]!) && lines[i - 1]!.length <= 200) {
    let top = i - 1;
    if (top > 0 && lines[top - 1]!.trim() && !/[.!?]\s*$/.test(lines[top - 1]!) && lines[top - 1]!.length + lines[top]!.length <= 200) top--;
    return top;
  }
  return at;
}

export interface NewText {
  /** what this message adds to the conversation */
  text: string;
  /** what its writer wrote, the sign-off too: all above the quote (to learn their signature) */
  own: string;
  /** something was left out (a quote, a signature) */
  cut: boolean;
}

/**
 * What message `text` adds, given the earlier messages' texts: its trailing quote (lines the
 * conversation already has, or marked with ">", and the attribution above them), and a "-- "
 * signature, left out. A reply written between quoted lines keeps them (they're what it
 * answers); only the quote after its last answer goes. Nothing left: the whole text.
 */
export function newText(text: string, earlier: readonly string[]): NewText {
  const shown = text.replace(/\r\n?/g, '\n').split('\n');
  // What's looked at: the lines without their formatting (an attribution in bold, a reply that
  // quotes a formatted message in plain text); what's kept has it.
  const lines = shown.map(unformatted);
  const known = new Set<string>();
  /** The pictures the earlier messages have: a quote's copy of one is the same picture. */
  const pics = new Set<string>();
  for (const e of earlier) for (const l of e.split('\n')) {
    const n = normLine(l);
    if (isPicture(l)) pics.add(unformatted(l).replace(/^[\s>]+/, '').trim());
    else if (n) known.add(n);
  }
  const quoted = (l: string) => /^\s*>/.test(l) || known.has(normLine(l));
  // A "-- " signature at the very end, under the quote (as many mail programs put it, below
  // a reply written on top): set aside first, so the quote above it is found.
  let bottom = lines.length;
  for (let i = lines.length - 1; i > 0; i--) {
    if (/^\s*>/.test(lines[i]!)) break;
    if (/^--\s?$/.test(lines[i]!)) {
      bottom = i;
      break;
    }
  }
  // The quote at the end: from the bottom up, while each line is blank, marked or known (or a
  // picture an earlier message has: the quote's copy of one, left out with it). A picture of the
  // reply's own stops it, even under a quote header seen before (another reply to the same message).
  const theirs = (l: string) => isPicture(l) && pics.has(l.trim());
  // An edit (#149: what it changes quoted above, ✏️ and its new text under it) ends as the old
  // one did, so lines seen before are its own there: only a marked quote under it goes.
  const edit = readsAsEdit(lines.filter((l) => !/^\s*>/.test(l)).join('\n'));
  const under = (l: string) => (edit ? /^\s*>/.test(l) : quoted(l) || theirs(l));
  let k = bottom;
  while (k > 0 && (!lines[k - 1]!.trim() || under(lines[k - 1]!))) k--;
  let above = lines.length;
  let end = lines.length;
  // A quote only if there's something to it: a marked line, or a long line seen before (a
  // short one, "Thanks!", may well be said again).
  const tail = lines.slice(k, bottom);
  if (tail.some((l) => /^\s*>/.test(l) || normLine(l).length >= SUBSTANTIAL)) {
    above = end = attributionAbove(lines, k);
    // A sign-off already said in an earlier message ("Best,", the name), just above: never the
    // reply's first line ("+1", said by everyone before, is still what this one says).
    const first = lines.findIndex((l) => l.trim());
    while (!edit && end - 1 > first && (!lines[end - 1]!.trim() || known.has(normLine(lines[end - 1]!)))) end--;
  }
  // A signature after the standard "-- " line: the lines up to `n`, without it.
  const sigOf = (n: number) => {
    const sig = lines.slice(0, n).findIndex((l) => /^--\s?$/.test(l));
    return shown.slice(0, sig > 0 ? sig : n);
  };
  const out = tidy(sigOf(end));
  const own = tidy(sigOf(above));
  if (!out) return { text: tidy(shown), own: own || tidy(shown), cut: false };
  return { text: out, own, cut: out !== tidy(shown) };
}

/** Lines joined, without blank lines at either end or more than one in a row. */
function tidy(lines: string[]): string {
  return lines
    .map((l) => l.replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The closing lines every one of `texts` ends with (a sender's signature, learned from their
 *  messages in the conversation): none unless there are two texts, and never all of one. */
export function commonTail(texts: readonly string[]): string[] {
  if (texts.length < 2) return [];
  const split = texts.map((t) => t.split('\n').filter((l) => l.trim()));
  const tail: string[] = [];
  for (let i = 1; ; i++) {
    const at = split.map((ls) => ls[ls.length - i]);
    if (at.some((l) => l == null) || split.some((ls) => ls.length <= i)) break;
    const n = normLine(at[0]!);
    if (!n || at.some((l) => normLine(l!) !== n)) break;
    tail.unshift(at[0]!);
  }
  return tail;
}

/** `text` without the closing lines `tail` (as commonTail found them). */
export function withoutTail(text: string, tail: readonly string[]): string {
  if (!tail.length) return text;
  const lines = text.split('\n');
  let i = lines.length;
  for (let j = tail.length - 1; j >= 0; j--) {
    while (i > 0 && !lines[i - 1]!.trim()) i--;
    if (i === 0 || normLine(lines[i - 1]!) !== normLine(tail[j]!)) return text;
    i--;
  }
  return tidy(lines.slice(0, i)) || text;
}

/** Words that close a message right above the writer's name ("Kind regards", "Thanks,",
 *  "Venlig hilsen"…): the one place a phrase is recognized, and only next to the name. */
const SIGN_OFF =
  /^(?:(?:kind|best|warm|many)\s+(?:regards|wishes|thanks)|regards|best|cheers|thanks(?:\s+again)?|thank\s+you|br|mvh|vh|hilsen|venlig\s+hilsen|med\s+venlig\s+hilsen|de\s+bedste\s+hilsner|mange\s+hilsner|viele\s+grüße|mit\s+freundlichen\s+grüßen|lg|vg)[\s,.!]*$/i;

// One emoji: a pictograph (with a skin tone, a variation selector, or joined to more by a
// zero-width joiner), or a flag (two regional letters), or a keycap.
const EMOJI = String.raw`(?:\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)*(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)*)*|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)`;
const REACTION = new RegExp(`^\\s*(?:${EMOJI}\\s*){1,3}$`, 'u');
const LEADING = new RegExp(`^\\s*(?:${EMOJI}\\s*){1,3}(?:\\s|$)`, 'u');

/** A reply that is only an emoji (one to three, as a reaction is): them, spaces taken out; else
 *  null. Its bubble's text, so the quote and signature are already gone. */
export function reactionEmoji(text: string): string | null {
  const plain = unformatted(text);
  return REACTION.test(plain) ? plain.replace(/\s+/g, '') : null;
}

/** What a reply quotes of a bubble: what its writer wrote, not what they quoted (a reply to a
 *  reply quotes one level, as the bubble shows). Only a quote: that, so there's something. */
export function ownText(text: string): string {
  const lines = text.split('\n');
  const own = (l: string) => l.trim() && !/^\s*>/.test(l) && !PICTURE.test(l.trim());
  if (!lines.some(own)) return text;
  return lines.filter((l) => !/^\s*>/.test(l)).join('\n').replace(/\n\s*\n(\s*\n)+/g, '\n\n');
}

/** An edit's new text (#149): its bubble's text (the quote of what it corrects already gone)
 *  without the ✏️ before it, with or without its variation selector, as Delta Chat's spec has it. */
export function editText(text: string): string {
  return text.replace(/^\s*\u270F\uFE0F?\s*/u, '').trim();
}

/** Whether a bubble's text (its quote already gone) reads as an edit (#149): ✏️ before its
 *  words. For one the core hasn't judged yet, its body not stored when the list was read. */
export function readsAsEdit(text: string): boolean {
  return /^\s*\u270F/u.test(unformatted(text));
}

/** Whether a message's first words (its snippet) are one to three emoji: it may be a reaction,
 *  so it isn't shown as a bubble while its text is read. */
export function mayBeReaction(snippet: string | null | undefined): boolean {
  return !!snippet && LEADING.test(snippet);
}

/**
 * `text` without its writer's signature, found by their name: a line near the end that is their
 * name (or first name), and all under it (a title, addresses, phone numbers, a logo, links: up
 * to a dozen lines), with a sign-off just above it ("Kind regards", or any short line ending
 * with a comma). For a sender whose messages here don't all end the same way, so `commonTail`
 * can't learn it, as a first message often doesn't. Never the first line: what's written stays.
 */
export function withoutSignOff(text: string, name: string | null | undefined): string {
  const full = normLine(name ?? '');
  const first = full.split(' ')[0] ?? '';
  if (first.length < 2) return text;
  const isName = (l: string) => {
    const n = normLine(l).replace(/[,.]$/, '');
    return n === full || n === first || (n.length >= 3 && full.startsWith(`${n} `));
  };
  const lines = text.split('\n');
  const filled = lines.map((_, i) => i).filter((i) => lines[i]!.trim());
  for (let k = Math.max(1, filled.length - 13); k < filled.length; k++) {
    const at = filled[k]!;
    const under = filled.slice(k + 1).map((i) => lines[i]!);
    if (!isName(lines[at]!) || under.some((l) => l.trim().length > 200)) continue;
    // Only a name closing the message: under a sign-off, or its last line. A name on a line of
    // its own elsewhere (in a list, as an answer) is what was written.
    const above = unformatted(lines[filled[k - 1]!]!).trim();
    const signedOff = k > 1 && (SIGN_OFF.test(above) || (above.length <= 30 && /,$/.test(above)));
    if (!signedOff && k < filled.length - 1) continue;
    const cut = signedOff ? filled[k - 1]! : at;
    // A P.S. under the signature is written too: kept.
    const ps = filled.slice(k + 1).find((i) => /^\s*p\.?\s?s\b/i.test(unformatted(lines[i]!)));
    return tidy([...lines.slice(0, cut), ...(ps != null ? ['', ...lines.slice(ps)] : [])]) || text;
  }
  return text;
}

/** A conversation that reads like a chat, to suggest showing it as one: at least three
 *  messages, between two to four people, and no one of them doing all the talking. */
export function chatLike(senders: readonly string[]): boolean {
  if (senders.length < 3) return false;
  const count = new Map<string, number>();
  for (const s of senders) count.set(s.toLowerCase(), (count.get(s.toLowerCase()) ?? 0) + 1);
  return count.size >= 2 && count.size <= 4 && Math.max(...count.values()) <= senders.length - 1;
}

// ---- formatting (#173): *bold*, _italic_, ~strikethrough~ and `code`, typed as marks in the box
// and sent as HTML (<b>, <i>, <s>, <code>). A bubble's text carries its formatting as private-use
// characters (`FORMAT`), one on either side of what's formatted, within a line: `htmlText` puts
// them in for those tags, the bubble draws them, and what's compared leaves them out
// (`normLine`, `newText`), so a plain reply quoting a formatted message still finds its quote.

export type Style = 'b' | 'i' | 's' | 'code';
export const FORMAT: Readonly<Record<Style, string>> = { b: '\uE000', i: '\uE001', s: '\uE002', code: '\uE003' };
const STYLE_OF = new Map(Object.entries(FORMAT).map(([k, v]) => [v, k as Style]));
const MARKERS = /[\uE000-\uE004]/g;
/** The mark typed for each. */
const MARK: Readonly<Record<Style, string>> = { b: '*', i: '_', s: '~', code: '`' };
const TAG: Readonly<Record<Style, string>> = { b: 'b', i: 'i', s: 's', code: 'code' };

/** `text` without its formatting (and code blocks' line marks, `CODE_LINE`). */
export function unformatted(text: string): string {
  return text.replace(MARKERS, '');
}

/** What's kept as typed: `code` (its text is never formatted: * and _ are common in code), and
 *  links and addresses (an _ in a URL). A link ends before the punctuation after it. */
const KEPT = /`([^`\n]+)`|\b(?:https?:\/\/|www\.)\S+?(?=[*_~.,;:!?)\]'"]*(?:\s|$))|[^\s@*_~`]+@[^\s@]+\.[^\s@*_~]*[^\s@*_~.,;:!?)\]'"]/g;
const reEsc = (c: string) => c.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
/** A mark at a word's edges, around something that doesn't start or end with a space. */
const EMPHASIS = (['b', 'i', 's'] as const).map((st) => {
  const m = reEsc(MARK[st]);
  return [st, new RegExp(`(^|[^\\p{L}\\p{N}${m}])${m}(?=\\S)(.*?\\S)${m}(?![\\p{L}\\p{N}${m}])`, 'gu')] as const;
});

/** A line as typed in the box, its marks made formatting: `code` first, then *bold*, _italic_
 *  and ~strikethrough~, each only at a word's edges, so 2*3*4, snake_case and a lone * stay as
 *  they are; never across lines, nor in a link or an address. */
export function marksFormat(line: string): string {
  const kept: string[] = [];
  // Set aside (as one private character each, which counts as a word's edge), then put back.
  let s = line.replace(KEPT, (all, code: string | undefined) => {
    kept.push(code != null ? FORMAT.code + code + FORMAT.code : all);
    return String.fromCharCode(0xe100 + kept.length - 1);
  });
  for (const [st, re] of EMPHASIS) s = s.replace(re, (_, before: string, inner: string) => before + FORMAT[st] + inner + FORMAT[st]);
  return s.replace(/[\uE100-\uEFFF]/g, (c) => kept[c.charCodeAt(0) - 0xe100] ?? c);
}

/** Formatted text as typed again: each style's mark where it was, and a code block between ```
 *  lines, without the blank lines that set it apart (for Edit, which puts a sent message back
 *  in the box). */
export function formatMarks(text: string): string {
  const out: string[] = [];
  let inCode = false;
  let closed = false;
  for (const l of text.split('\n')) {
    const code = l.startsWith(CODE_LINE);
    if (code && !inCode) {
      while (out.length && !out[out.length - 1]!.trim()) out.pop();
      out.push('```');
    } else if (!code && inCode) {
      out.push('```');
      closed = true;
    }
    inCode = code;
    if (closed && !code && !l.trim()) continue;
    closed = false;
    out.push(code ? l.slice(1) : l.replace(MARKERS, (c) => MARK[STYLE_OF.get(c)!] ?? ''));
  }
  if (inCode) out.push('```');
  return out.join('\n');
}

/** Formatted text (a line) as HTML, `esc` escaping the text: <b>, <i>, <s> and <code>, nested
 *  as they open and close. */
export function formatHtml(text: string, esc: (s: string) => string): string {
  const open: Style[] = [];
  let out = '';
  let run = '';
  for (const c of text) {
    const st = STYLE_OF.get(c);
    if (!st) {
      run += c;
      continue;
    }
    out += esc(run);
    run = '';
    const k = open.lastIndexOf(st);
    if (k < 0) {
      open.push(st);
      out += `<${TAG[st]}>`;
    } else {
      // Closed: those opened inside it close with it and open again after.
      const inner = open.splice(k);
      for (const x of [...inner].reverse()) out += `</${TAG[x]}>`;
      for (const x of inner.slice(1)) out += `<${TAG[x]}>`;
      open.push(...inner.slice(1));
    }
  }
  out += esc(run);
  for (const x of [...open].reverse()) out += `</${TAG[x]}>`;
  return out;
}

/** A run of text the same throughout: how it's formatted. */
export interface Run {
  text: string;
  styles: Style[];
}
/** Formatted text as runs, to draw: a line ends whatever is open. */
export function formatRuns(text: string): Run[] {
  const runs: Run[] = [];
  let on: Style[] = [];
  let run = '';
  const push = () => {
    if (run) runs.push({ text: run, styles: on });
    run = '';
  };
  for (const c of text) {
    const st = STYLE_OF.get(c);
    if (st) {
      push();
      on = on.includes(st) ? on.filter((x) => x !== st) : [...on, st];
    } else if (c === '\n' && on.length) {
      push();
      on = [];
      run = c;
    } else run += c;
  }
  push();
  return runs;
}

/** ⌘B, ⌘I or ⌘⇧X in the box: the selection between `start` and `end` of `value` in `style`'s
 *  marks, or out of them if it's in them already (just outside it, or its own ends), its spaces
 *  at either end left outside; nothing selected, a pair of them with the caret between. What
 *  goes where (`from`–`to` replaced by `insert`) and the selection after, around the same text. */
export function toggleMark(value: string, start: number, end: number, style: Exclude<Style, 'code'>): { from: number; to: number; insert: string; start: number; end: number } {
  const m = MARK[style];
  // Around it already: the marks just outside it go.
  if (start >= 1 && value[start - 1] === m && value[end] === m && (end > start || value[start - 2] !== m)) {
    const text = value.slice(start, end);
    return { from: start - 1, to: end + 1, insert: text, start: start - 1, end: end - 1 };
  }
  const sel = value.slice(start, end);
  // Its own ends are the marks: they go.
  if (sel.length >= 2 && sel.startsWith(m) && sel.endsWith(m)) {
    return { from: start, to: end, insert: sel.slice(1, -1), start, end: end - 2 };
  }
  const lead = sel.length - sel.trimStart().length;
  const trail = sel.trimStart().length - sel.trim().length;
  const a = start + lead;
  const b = Math.max(a, end - trail);
  const text = value.slice(a, b);
  return { from: a, to: b, insert: m + text + m, start: a + 1, end: b + 1 };
}

// ---- code blocks: lines between ``` lines in the box (`fencedParts`), sent as <pre><code>. In a bubble's text
// each line of one starts with `CODE_LINE` (`htmlText` reads a <pre> so), its spacing as it is
// and its blank lines too, so it holds together as one block; `FormattedText` draws it.

export const CODE_LINE = '\uE004';
/** A bubble's text as its code blocks (lines marked `CODE_LINE`, the marks taken off) and the
 *  text around them. */
export function codeParts(text: string): ({ code: string } | { text: string })[] {
  const parts: ({ code: string } | { text: string })[] = [];
  let run: string[] = [];
  let inCode = false;
  for (const l of text.split('\n')) {
    const code = l.startsWith(CODE_LINE);
    if (code !== inCode && run.length) parts.push(inCode ? { code: run.join('\n') } : { text: run.join('\n') });
    if (code !== inCode) run = [];
    inCode = code;
    run.push(code ? l.slice(1) : l);
  }
  if (run.length) parts.push(inCode ? { code: run.join('\n') } : { text: run.join('\n') });
  return parts;
}
