// Find in the open message (Ctrl/⌘+F, #54's second part): the text typed in the find bar is
// marked in the shown message's body (the reader's, or the open cards of a conversation), the
// current one in a stronger colour, with Enter / Shift+Enter (or the bar's arrows) going from one
// to the next. An HTML body's matches are <mark>s in its frame; a plain body's are painted as CSS
// highlights (its nodes are drawn by the app), as the search's words are (lib/bodyMarks.ts).

import { createEffect, createRoot, createSignal, on } from 'solid-js';
import { markWords, matchRanges, unmarkWords } from './bodyMarks';
import { readerMessageId, readerThread } from '../state';

export const [findOpen, setFindOpen] = createSignal(false);
export const [findText, setFindText] = createSignal('');
/** The current match (0-based) and how many there are. */
export const [findPos, setFindPos] = createSignal({ index: 0, total: 0 });

/** Bumped when a message body is drawn (a frame loaded, a plain body shown): find looks again. */
const [bodies, setBodies] = createSignal(0);
export const noteBodyShown = () => setBodies((n) => n + 1);

const HIT = 'find-hit';
const CURRENT = 'find-current';
const HIT_STYLE = 'background: rgba(255, 204, 0, 0.75); color: #000; border-radius: 2px;';
const CURRENT_STYLE = 'background: rgb(255, 150, 50); color: #000; border-radius: 2px;';

type Hit = { mark: HTMLElement } | { range: Range };
let hits: Hit[] = [];

/** Where the open message's bodies are: the reader pane. */
const pane = () => document.querySelector<HTMLElement>('.pane-reader');

/** Is there a message body to look in? */
export function bodyShown(): boolean {
  return !!pane()?.querySelector('.reader-body, .conv-cards');
}

function highlight(name: string): Highlight | undefined {
  const reg = typeof CSS !== 'undefined' ? CSS.highlights : undefined;
  if (!reg || typeof Highlight === 'undefined') return undefined;
  let h = reg.get(name);
  if (!h) {
    h = new Highlight();
    // The current one is painted over the others.
    if (name === CURRENT) h.priority = 1;
    reg.set(name, h);
  }
  return h;
}

function clear() {
  highlight(HIT)?.clear();
  highlight(CURRENT)?.clear();
  for (const f of pane()?.querySelectorAll('iframe') ?? []) {
    const doc = f.contentDocument;
    if (doc) unmarkWords(doc, HIT);
  }
  hits = [];
}

/** The text as a pattern in `highlightRegex`'s shape: group 1 the (empty) boundary, group 2 the
 *  match; any case. */
export function findPattern(text: string): RegExp {
  return new RegExp(`()(${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
}

/** Mark every match in the shown bodies, in the order they're shown. */
function mark() {
  clear();
  const text = findText();
  const root = pane();
  if (!text || !root) return;
  const re = findPattern(text);
  const hl = highlight(HIT);
  for (const el of root.querySelectorAll<HTMLElement>('iframe, .plain')) {
    if (el instanceof HTMLIFrameElement) {
      const doc = el.contentDocument;
      if (doc) for (const m of markWords(doc, re, HIT, HIT_STYLE)) hits.push({ mark: m });
    } else if (hl) {
      // Not the quote's own "Show quoted text".
      for (const r of matchRanges(el, re).filter((r) => !r.startContainer.parentElement?.closest('summary'))) {
        hl.add(r);
        hits.push({ range: r });
      }
    }
  }
}

const alive = (h: Hit) => ('mark' in h ? h.mark.isConnected : h.range.startContainer.isConnected);

/** Show `index` as the current match; scroll to it when `reveal`. */
function setCurrent(index: number, reveal: boolean) {
  const total = hits.length;
  const i = total ? ((index % total) + total) % total : 0;
  setFindPos({ index: i, total });
  const cur = highlight(CURRENT);
  cur?.clear();
  hits.forEach((h, k) => {
    if ('mark' in h) h.mark.style.cssText = k === i ? CURRENT_STYLE : HIT_STYLE;
  });
  const h = hits[i];
  if (!h) return;
  if ('range' in h) cur?.add(h.range);
  if (reveal) {
    show(h);
    // Again once an opened quote has grown its frame.
    setTimeout(() => alive(h) && show(h), 80);
  }
}

/** Open the quotes it's in and scroll the pane so the match is in the middle. */
function show(h: Hit) {
  const node = 'mark' in h ? h.mark : h.range.startContainer;
  for (let el = node instanceof Element ? node : node.parentElement; el; el = el.parentElement) {
    if (el.tagName === 'DETAILS') (el as HTMLDetailsElement).open = true;
  }
  let rect: DOMRect;
  if ('mark' in h) {
    rect = h.mark.getBoundingClientRect();
    const frame = h.mark.ownerDocument.defaultView?.frameElement;
    if (frame) {
      const fr = frame.getBoundingClientRect();
      rect = new DOMRect(rect.left + fr.left, rect.top + fr.top, rect.width, rect.height);
    }
  } else rect = h.range.getBoundingClientRect();
  const scroller = pane()?.querySelector<HTMLElement>('.reader-scroll, .conv-scroll');
  if (!scroller) return;
  const sr = scroller.getBoundingClientRect();
  const margin = 40;
  if (rect.top < sr.top + margin || rect.bottom > sr.bottom - margin) {
    scroller.scrollTop += rect.top - (sr.top + sr.height / 2);
  }
}

/** Go to the next (1) or previous (-1) match. */
export function findStep(dir: 1 | -1) {
  if (hits.some((h) => !alive(h))) mark();
  setCurrent(findPos().index + dir, true);
}

/** Open the find bar (focused, its text picked). */
export function openFind() {
  setFindOpen(true);
  queueMicrotask(() => {
    const el = document.querySelector<HTMLInputElement>('.find-bar input');
    el?.focus();
    el?.select();
  });
}

export function closeFind() {
  setFindOpen(false);
}

createRoot(() => {
  let t: ReturnType<typeof setTimeout> | undefined;
  // Typing: look again, from the first match, and go there.
  createEffect(
    on([findOpen, findText], ([open]) => {
      clearTimeout(t);
      if (!open) {
        clear();
        setFindPos({ index: 0, total: 0 });
        return;
      }
      t = setTimeout(() => {
        mark();
        setCurrent(0, true);
      }, 120);
    }),
  );
  // Another message: nothing found in it until its body is drawn.
  createEffect(
    on(
      () => `${readerThread()?.id ?? ''}:${readerMessageId() ?? ''}`,
      () => {
        clear();
        setFindPos({ index: 0, total: 0 });
      },
      { defer: true },
    ),
  );
  // A body drawn (the new message's, or this one again with its pictures): look again, at the
  // same match.
  createEffect(
    on(
      bodies,
      () => {
        if (!findOpen()) return;
        clearTimeout(t);
        t = setTimeout(() => {
          const was = findPos().index;
          mark();
          setCurrent(Math.min(was, Math.max(0, hits.length - 1)), false);
        }, 60);
      },
      { defer: true },
    ),
  );
});
