// A message as a chat bubble (#131): only what its sender wrote this time. The quote of earlier
// messages ("On … wrote:" and what follows, Outlook's "From: … Sent: …" block or "Original
// Message" line), a "-- " signature and a closing sign-off ("Kind regards" and a name) are cut
// off; the whole message stays a click away. Pure functions (no imports), for the unit tests.

export interface ChatText {
  /** what's new in the message, trimmed */
  text: string;
  /** something was cut off (the bubble offers the whole message) */
  cut: boolean;
}

/** Words that close a message, before a name: "Kind regards", "Thanks,", "Venlig hilsen"… */
const SIGN_OFF =
  /^(?:(?:kind|best|warm|many)\s+(?:regards|wishes|thanks)|regards|best|cheers|thanks(?:\s+again)?|thank\s+you|br|mvh|vh|hilsen|venlig\s+hilsen|med\s+venlig\s+hilsen|de\s+bedste\s+hilsner|mange\s+hilsner|viele\s+grüße|mit\s+freundlichen\s+grüßen|lg|vg|sent\s+from\s+my\s+\w+(?:\s+\w+)?)[\s,.!]*$/i;

/** A line that starts the quote of the message answered, with what may follow it. */
const ATTRIBUTION = [
  // "On Fri, Dec 11, 2026 at 8:46 AM, Jane Doe <jane@example.com> wrote:" (maybe over two lines)
  /^\s*On\b.{0,200}\bwrote:\s*$/i,
  // Danish, German, Swedish, Norwegian, French, Spanish, Dutch
  /^\s*Den\b.{0,200}\bskrev\b.{0,120}:\s*$/i,
  /^\s*Am\b.{0,200}\bschrieb\b.{0,120}:\s*$/i,
  /^\s*Le\b.{0,200}\ba écrit\s*:\s*$/i,
  /^\s*El\b.{0,200}\bescribió\s*:\s*$/i,
  /^\s*Op\b.{0,200}\bschreef\b.{0,120}:\s*$/i,
  /^\s*-{2,}\s*(?:Original Message|Oprindelig meddelelse|Ursprüngliche Nachricht|Forwarded message)\s*-{2,}\s*$/i,
  /^\s*_{10,}\s*$/,
];

/** Outlook's header block: "From: …" with "Sent:" or "Date:" in the next few lines. */
function outlookBlock(lines: string[], i: number): boolean {
  if (!/^\s*\*?(?:From|Fra|Von|De)\s*:\*?\s/i.test(lines[i]!)) return false;
  return lines.slice(i + 1, i + 5).some((l) => /^\s*\*?(?:Sent|Date|Sendt|Dato|Gesendet|Datum|Envoyé)\s*:\*?\s/i.test(l));
}

const blank = (s: string) => s.trim() === '';

/** A line that only stands for a picture (Outlook's "[cid:image001.png@01DD…]", Gmail's
 *  "[image: logo]", Apple Mail's "<mime-attachment.png>"): not words, and different in each
 *  message, so a signature with a logo wouldn't be learned. */
const PICTURE_LINE = /^\s*(?:\[cid:[^\]]*\]|\[image:[^\]]*\]|<[^<>\s]+\.(?:png|jpe?g|gif|webp|bmp)>)\s*$/i;

/** The new text in a message's plain text. */
export function chatText(raw: string, from?: string | null): ChatText {
  let lines = raw.replace(/\r\n?/g, '\n').split('\n').filter((l) => !PICTURE_LINE.test(l));
  const total = lines.filter((l) => !blank(l)).length;
  // The quote: from its first line on.
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    // An attribution split over two lines ("On …, Jane Doe <jane@\nexample.com> wrote:").
    const two = i + 1 < lines.length ? `${l} ${lines[i + 1]}` : l;
    if (ATTRIBUTION.some((re) => re.test(l)) || (/^\s*On\b/i.test(l) && /\bwrote:\s*$/i.test(two) && two.length < 260) || outlookBlock(lines, i)) {
      end = i;
      break;
    }
    // Quoted lines to the end (with nothing written below them): the quote, without its words.
    if (/^\s*>/.test(l) && lines.slice(i).every((x) => blank(x) || /^\s*>/.test(x))) {
      end = i;
      break;
    }
  }
  lines = lines.slice(0, end);
  // A "-- " signature.
  const sig = lines.findIndex((l) => l === '-- ' || l === '--');
  if (sig >= 0) lines = lines.slice(0, sig);
  // A sign-off: "Kind regards" and up to three short lines (a name, a title) at the end; or,
  // when the sender's name follows it, their whole signature (a title, addresses, phone
  // numbers, links: up to a dozen lines).
  const filled = lines.map((l, i) => [l, i] as const).filter(([l]) => !blank(l));
  const name = norm(from ?? '');
  const named = (x: string) => name.length >= 3 && norm(x).startsWith(name);
  for (let k = Math.max(0, filled.length - 13); k < filled.length; k++) {
    const [l, i] = filled[k]!;
    const after = filled.slice(k + 1);
    // (Never the whole message: "Thanks!" alone is what was written.)
    if (!SIGN_OFF.test(l.trim()) || k === 0) continue;
    const short = after.length <= 3 && after.every(([x]) => x.trim().length <= 40);
    const signature = after.length > 0 && named(after[0]![0]) && after.every(([x]) => x.trim().length <= 200);
    if (short || signature) {
      lines = lines.slice(0, i);
      break;
    }
  }
  const text = lines.join('\n').replace(/^\s*\n/, '').trimEnd();
  const kept = text.split('\n').filter((l) => !blank(l)).length;
  return { text, cut: kept < total };
}

/** An HTML body as plain text, its quote left out (blockquotes, Gmail's and Outlook's quote
 *  blocks) unless `withQuote`: lines from blocks and <br>s. Needs a DOMParser. */
export function htmlText(html: string, withQuote = false): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('style, script, head').forEach((e) => e.remove());
  if (!withQuote) doc.querySelectorAll('blockquote, .gmail_quote, .gmail_attr, .moz-cite-prefix, #divRplyFwdMsg, #appendonsend').forEach((e) => e.remove());
  const out: string[] = [];
  let line = '';
  const BLOCK = /^(?:P|DIV|LI|TR|H[1-6]|UL|OL|TABLE|SECTION|ARTICLE|HEADER|FOOTER|PRE|HR)$/;
  const walk = (n: Node) => {
    if (n.nodeType === 3) {
      line += (n.textContent ?? '').replace(/\s+/g, ' ');
      return;
    }
    if (n.nodeType !== 1) return;
    const tag = (n as Element).tagName;
    if (tag === 'BR') {
      out.push(line);
      line = '';
      return;
    }
    const block = BLOCK.test(tag);
    if (block && line.trim()) {
      out.push(line);
      line = '';
    }
    n.childNodes.forEach(walk);
    if (block) {
      out.push(line);
      line = '';
    }
  };
  walk(doc.body);
  out.push(line);
  return out
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const norm = (l: string) => l.replace(/\s+/g, ' ').trim().toLowerCase();

/** The closing lines a sender's messages share (their signature, learned from the
 *  conversation): the longest run of non-blank lines that ends at least two of `texts`, at
 *  most eight lines, and not the whole of any message. Empty when there's none. */
export function commonTail(texts: string[]): string[] {
  const tails = texts.map((x) => x.split('\n').filter((l) => l.trim() !== '').map(norm));
  let best: string[] = [];
  for (let a = 0; a < tails.length; a++) {
    for (let b = a + 1; b < tails.length; b++) {
      const x = tails[a]!;
      const y = tails[b]!;
      let n = 0;
      while (n < 8 && n < x.length - 1 && n < y.length - 1 && x[x.length - 1 - n] === y[y.length - 1 - n]) n++;
      if (n > best.length) best = x.slice(x.length - n);
    }
  }
  // One short line ("Thanks") is what was written, not a signature.
  return best.length === 1 && best[0]!.length < 12 ? [] : best;
}

/** The text without `tail` (lines, as `commonTail` gives them, or a signature's text) at its
 *  end; unchanged when it doesn't end so, or is nothing else. */
export function withoutTail(text: string, tail: string[]): string {
  if (tail.length === 0) return text;
  const lines = text.split('\n');
  const filled = lines.map((l, i) => [norm(l), i] as const).filter(([l]) => l !== '');
  if (filled.length <= tail.length) return text;
  const end = filled.slice(filled.length - tail.length);
  if (!end.every(([l], k) => l === tail[k])) return text;
  return lines.slice(0, end[0]![1]).join('\n').trimEnd();
}

/** A signature's text as lines, as `withoutTail` takes them. */
export function signatureLines(text: string): string[] {
  return text.split('\n').map(norm).filter((l) => l !== '' && l !== '--');
}

/** The containers mail programs mark a signature with: Gmail's, Outlook's, Thunderbird's. */
const SIGNATURE = '.gmail_signature, [data-smartmail="gmail_signature"], #Signature, .moz-signature, [id^="ms-outlook-mobile-signature"]';

/** The pictures in an HTML body, outside its quote: inline ones (`data:`, as the core puts a
 *  message's own pictures in) and, where `remote`, ones from the web; not tracking pixels or
 *  tiny icons, nor those in its signature: in a container marked as one, or, given `kept` (the
 *  text the bubble shows), after text that was cut from it (a sign-off, a signature with a
 *  logo). One between what's kept and what was cut stays. Needs a DOMParser. */
export function htmlPictures(html: string, remote: boolean, kept?: string): string[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('style, script, head').forEach((e) => e.remove());
  doc.querySelectorAll(`blockquote, .gmail_quote, .gmail_attr, .moz-cite-prefix, #divRplyFwdMsg, #appendonsend, ${SIGNATURE}`).forEach((e) => e.remove());
  // How much text a picture may come after: what's kept, give or take a little (the bubble's
  // text is read from the same body, but spaces and a bullet or two can differ).
  const compact = (s: string) => s.replace(/\s+/g, '').length;
  const room = kept == null ? Infinity : compact(kept) + 3;
  const out: string[] = [];
  let before = 0;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === 3) {
      before += compact(n.textContent ?? '');
      continue;
    }
    if ((n as Element).tagName !== 'IMG') continue;
    const img = n as HTMLImageElement;
    const src = img.getAttribute('src') ?? '';
    const w = Number(img.getAttribute('width') ?? '0');
    const h = Number(img.getAttribute('height') ?? '0');
    if ((w > 0 && w < 24) || (h > 0 && h < 24)) continue;
    if (before > room) continue;
    if (src.startsWith('data:image/') || (remote && /^https?:\/\//i.test(src))) out.push(src);
  }
  return [...new Set(out)];
}
