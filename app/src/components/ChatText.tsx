import { createMemo, createSignal, For, onCleanup, Show, type JSX } from 'solid-js';
import type { MessageDetail } from '../api';
import { CODE_LINE, codeParts, FORMAT, formatRuns, PICTURE, pictureLine, type Style } from '../lib/chat';
import { t } from '../locales';
import { CloseIcon } from './Icons';
import { Modal } from './Modal';
import { LinkifiedText } from './Reader';

// A chat message's text (#131): read from its HTML, and drawn in its bubble with its quotes
// and pictures.

const BLOCK = new Set(['p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'table', 'ul', 'ol', 'section', 'article', 'header', 'footer', 'dl', 'dt', 'dd', 'hr']);

/** The tags a bubble shows formatted (#173), as `lib/chat.ts` marks them; styled spans and the
 *  like are read as plain text. */
const STYLE: Record<string, Style> = { b: 'b', strong: 'b', i: 'i', em: 'i', s: 's', del: 's', strike: 's', code: 'code' };

/** `text` with formatting `st` on either side of each line's words, after any quote marks
 *  (never across lines, nor on a picture's line or a signature's "-- "). */
function formatted(text: string, st: Style): string {
  const m = FORMAT[st];
  return text
    .split('\n')
    .map((l) => (!l.trim() || PICTURE.test(l.trim()) || /^--\s?$/.test(l) ? l : l.replace(/^(\s*(?:>\s?)*)(.*?)(\s*)$/, (all, before: string, words: string, after: string) => (words ? before + m + words + m + after : all))))
    .join('\n');
}
/** The tags of each style, to tell one inside another of the same (formatted once). */
const TAGS_OF = (st: Style) => Object.keys(STYLE).filter((k) => STYLE[k] === st).join(',');

/** The containers mail programs put a signature in: Gmail's, Outlook's, Thunderbird's, and this
 *  app's own (`lib/signatures.ts`). */
const SIGNATURE = '.gmail_signature, [data-smartmail="gmail_signature"], #Signature, .moz-signature, [id^="ms-outlook-mobile-signature"], div.signature';

/** Whether an HTML message has a layout of its own, as a newsletter does: it begins inside a table
 *  with others in it, or with a background. (Not one under its text: that's a signature, or
 *  a small table someone wrote.) */
export function isDesigned(html: string): boolean {
  if (!/<table/i.test(html)) return false;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll(`style, script, title, head, blockquote, .gmail_quote, ${SIGNATURE}`).forEach((e) => e.remove());
  const texts = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    // (Newsletters begin with a hidden line for the message list, padded with invisible characters.)
    if (!texts.currentNode.textContent!.replace(/[\s\u00AD\u034F\u200B-\u200F\uFEFF]/g, '')) continue;
    let table: Element | null = null;
    let hidden = false;
    for (let e = texts.currentNode.parentElement; e; e = e.parentElement) {
      if (/display:\s*none/i.test(e.getAttribute('style') ?? '')) hidden = true;
      if (e.tagName === 'TABLE') table = e;
    }
    if (hidden) continue;
    const colored = '[bgcolor], [background], [style*="background"]';
    return !!table && (table.matches(colored) || !!table.querySelector(`table, ${colored}`));
  }
  return false;
}

/** The pictures the chat has read, by their lines' names (see `pictureLine`). */
const pictures = new Map<string, string>();

/** An HTML message's text: paragraphs apart (a blank line), line breaks and other blocks as
 *  lines, quotes (<blockquote>) as "> " lines, an inline picture (one the message carries, as a
 *  data: URL) as a line naming it, a signature's container under a "-- " line (where `newText`
 *  cuts, the whole message keeping it), bold, italic, strikethrough and code marked as
 *  `FORMAT` (#173), other styles left out. Outlook writes each
 *  line as a paragraph of its own (`MsoNormal`, no margin), with an empty one between
 *  paragraphs: those are lines. */
export function htmlText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('style, script, title, head').forEach((e) => e.remove());
  const walk = (node: Node): string => {
    let s = '';
    node.childNodes.forEach((c) => {
      // (Without the characters that mark formatting here, should a message have them.)
      if (c.nodeType === Node.TEXT_NODE) s += (c.textContent ?? '').replace(/\s+/g, ' ').replace(/[\uE000-\uE004]/g, '');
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
        } else if (tag === 'pre') {
          // A code block: its lines and spacing as they are, each marked (`CODE_LINE`).
          const code = preText(c).replace(/[\uE000-\uE004]/g, '').replace(/\n$/, '');
          s += `\n${code.split('\n').map((l) => CODE_LINE + l.replace(/\s+$/, '')).join('\n')}\n`;
        } else if (STYLE[tag]) {
          const st = STYLE[tag]!;
          s += (c as Element).parentElement?.closest(TAGS_OF(st)) ? walk(c) : formatted(walk(c), st);
        } else if (tag === 'blockquote') {
          // (A code block in it as plain lines: `CODE_LINE` marks one only where a line starts.)
          const inner = walk(c).replaceAll(CODE_LINE, '').replace(/\n{3,}/g, '\n\n').trim();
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

/** A <pre>'s text as it is: its spaces and line breaks (<br> too), no formatting. */
function preText(node: Node): string {
  let s = '';
  node.childNodes.forEach((c) => {
    if (c.nodeType === Node.TEXT_NODE) s += c.textContent ?? '';
    else if (c.nodeType === Node.ELEMENT_NODE) s += (c as Element).tagName.toLowerCase() === 'br' ? '\n' : preText(c);
  });
  return s;
}

/** The picture shown over the window (a bubble's, clicked), if one is. */
const [viewing, setViewing] = createSignal<string | null>(null);

/** Text with its formatting (#173): bold, italic, strikethrough and code, links in any, and code
 *  blocks (`CODE_LINE`) as a block each, their spacing kept. */
export function FormattedText(props: { text: string }) {
  const parts = createMemo(() => codeParts(props.text));
  return <For each={parts()}>{(p) => ('code' in p ? <code class="chat-pre">{p.code}</code> : <Runs text={p.text} />)}</For>;
}
function Runs(props: { text: string }) {
  const runs = createMemo(() => formatRuns(props.text));
  const wrap = (styles: Style[], text: string): JSX.Element => {
    const [st, ...rest] = styles;
    if (!st) return <LinkifiedText text={text} />;
    const inner = wrap(rest, text);
    return st === 'b' ? <strong>{inner}</strong> : st === 'i' ? <em>{inner}</em> : st === 's' ? <s>{inner}</s> : <code class="chat-code">{inner}</code>;
  };
  return <For each={runs()}>{(r) => wrap(r.styles, r.text)}</For>;
}

/** A paragraph: its text, and its pictures where they are (clicked, one shows over the window). */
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
        {(r) => (r.pic ? <img class="chat-pic" src={r.pic} alt="" draggable={false} onClick={() => setViewing(r.pic!)} /> : <FormattedText text={r.text!.replace(/^\n+|\n+$/g, '')} />)}
      </For>
    </p>
  );
}

/** Text as shown in a bubble: its paragraphs (a little apart; a line break within one stays a
 *  line break), and lines marked with ">" (a reply written between the lines it answers) as a
 *  quote, each level of ">" inside the one before (a quote of a quote, as mail from elsewhere can
 *  have: the chat's own replies quote one level, `ownText`). */
type Block = { quote: false; paras: string[] } | { quote: true; blocks: Block[] };
function quoteBlocks(lines: { depth: number; text: string }[], depth: number): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i;
    if (lines[i]!.depth > depth) {
      while (j < lines.length && lines[j]!.depth > depth) j++;
      const blocks = quoteBlocks(lines.slice(i, j), depth + 1);
      if (blocks.length) out.push({ quote: true, blocks });
    } else {
      while (j < lines.length && lines[j]!.depth === depth) j++;
      const text = lines.slice(i, j).map((l) => l.text).join('\n');
      const paras = text.split(/\n\s*\n/).map((x) => x.replace(/^\n+|\n+$/g, '')).filter((x) => x.trim());
      if (paras.length) out.push({ quote: false, paras });
    }
    i = j;
  }
  return out;
}
export function BubbleText(props: { text: string }) {
  const blocks = createMemo(() =>
    quoteBlocks(
      props.text.split('\n').map((line) => {
        const marks = line.match(/^(\s*>\s?)+/)?.[0] ?? '';
        return { depth: (marks.match(/>/g) ?? []).length, text: line.slice(marks.length) };
      }),
      0,
    ),
  );
  const Blocks = (p: { blocks: Block[]; top: boolean }) => (
    <For each={p.blocks}>
      {(b) =>
        b.quote ? (
          <div class="chat-quote">
            <Blocks blocks={b.blocks} top={false} />
          </div>
        ) : p.top ? (
          <div class="chat-text">
            <For each={b.paras}>{(para) => <Para text={para} />}</For>
          </div>
        ) : (
          <For each={b.paras}>{(para) => <Para text={para} />}</For>
        )
      }
    </For>
  );
  return <Blocks blocks={blocks()} top={true} />;
}

/** A message's whole text: from its HTML, as the writer saw it, when there is one (a plain-text
 *  part may have lost its paragraphs: one made from HTML often has a line break where a
 *  paragraph ended). */
export const textOf = (d: MessageDetail) => (d.html ? htmlText(d.html) : (d.text ?? ''));

/** A picture clicked: over the window, as large as fits but never larger than it is; Esc, a
 *  click (on it or beside it) or × closes it. */
export function PictureView() {
  onCleanup(() => setViewing(null));
  return (
    <Show when={viewing()}>
      {(src) => (
        <Modal label={t('chat.picture')} class="pic-view" backdropClass="pic-view-back" onClose={() => setViewing(null)} focusCard>
          <img src={src()} alt="" draggable={false} onClick={() => setViewing(null)} />
          <button type="button" class="pic-view-close" aria-label={t('common.close')} title={t('common.close')} onClick={() => setViewing(null)}>
            <CloseIcon size={14} />
          </button>
        </Modal>
      )}
    </Show>
  );
}
