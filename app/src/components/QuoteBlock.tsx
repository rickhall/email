import { Node } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { render } from 'solid-js/web';
import { AutoHeightFrame } from './AutoHeightFrame';
import { CloseIcon } from './Icons';
import { buildSrcdoc } from './Reader';
import { cutPoints, splitAt, stamp, type CutPoint } from '../lib/quoteBlocks';
import { t } from '../locales';

// A block of the original in an inline answer (lib/quoteBlocks.ts): shown as the reader shows
// it, in its own frame, and never edited. Moving over it shows where a click answers (a line at
// the nearest place it can be split); clicking splits it there, with a line to write in between. In the editor's HTML it's only a placeholder,
// `<blockquote data-quote-block="id"></blockquote>`; its HTML is kept with the draft
// (`ComposeState.inlineQuote`) and put in when the message is built (`inlineHtml`). So the
// original's markup never goes through the editor, nor into the app's own page.

export interface QuoteBlockOptions {
  /** a block's HTML, by id */
  html: (id: string) => string | undefined;
  /** the original's CSS */
  css: () => string;
  /** the original's remote pictures may load (as in the reader) */
  remote: () => boolean;
  /** new blocks (a split): kept, by id */
  add: (blocks: Record<string, string>) => void;
  /** the quote's "On … wrote:" line (where the ••• to fold it goes, above it) */
  attribution: () => string | null;
  /** ••• over the quote: fold it back out of the message */
  fold: () => void;
}

/** Where the quote starts in the editor: its "On … wrote:" line just above its first part, or
 *  else that part. Null: no quote in it. */
export function quoteStart(doc: PMNode, attribution: string | null): number | null {
  let first: number | null = null;
  let before: { pos: number; node: PMNode } | null = null;
  let prev: { pos: number; node: PMNode } | null = null;
  doc.forEach((node, pos) => {
    if (first == null && node.type.name === QUOTE_BLOCK) {
      first = pos;
      before = prev;
    }
    prev = { pos, node };
  });
  if (first == null) return null;
  const b = before as { pos: number; node: PMNode } | null;
  if (b && attribution && b.node.type.name === 'paragraph') {
    const text = new DOMParser().parseFromString(attribution, 'text/html').body.textContent ?? '';
    if (b.node.textContent.trim() === text.trim()) return b.pos;
  }
  return first;
}

/** A split block's height in the whole it came from, by id: where its frame starts. */
const sizeHint = new Map<string, number>();

/** The cursor's line kept where the click was (`anchor`, in the window), while the frames
 *  around it settle to their heights: what's under the pointer doesn't move. Scrolled only as
 *  far as needed to show it, without an anchor (Enter on a picked block) or if it'd be out of
 *  view. */
function reveal(view: import('@tiptap/pm/view').EditorView, anchor: number | null = null): void {
  const go = () => {
    if (view.isDestroyed) return;
    const { node } = view.domAtPos(view.state.selection.from);
    const el = node instanceof Element ? node : node.parentElement;
    const pane = el?.closest<HTMLElement>('.cmp-scroll');
    if (!el || !pane) return;
    const r = el.getBoundingClientRect();
    const p = pane.getBoundingClientRect();
    if (anchor != null && anchor >= p.top && anchor + r.height <= p.bottom) pane.scrollTop += r.top - anchor;
    else el.scrollIntoView({ block: 'nearest' });
  };
  go();
  requestAnimationFrame(go);
  for (const ms of [150, 400, 1000]) setTimeout(go, ms);
}

// ------------------------------------------------------------- pruning

/** Take out the quote's parts between `lo` and `hi` (top-level positions) and the empty lines
 *  among them; what was written there stays. */
function pruneBetween(tr: Transaction, lo: number, hi: number): Transaction {
  const gone: [number, number][] = [];
  tr.doc.forEach((n, off) => {
    if (off < lo || off + n.nodeSize > hi) return;
    if (n.type.name === QUOTE_BLOCK || (n.type.name === 'paragraph' && n.content.size === 0)) gone.push([off, off + n.nodeSize]);
  });
  for (const [a, b] of gone.reverse()) tr.delete(a, b);
  return tr;
}

/** The quote's parts, in order: (position, node). */
function quoteParts(doc: PMNode): { pos: number; node: PMNode }[] {
  const out: { pos: number; node: PMNode }[] = [];
  doc.forEach((node, pos) => {
    if (node.type.name === QUOTE_BLOCK) out.push({ pos, node });
  });
  return out;
}

/** Keep `id`'s block's top at `top` on screen while the parts above it go (and the frames
 *  around settle): what's under the pointer doesn't move. */
function holdAt(view: EditorView, id: string, top: number): void {
  const go = () => {
    const el = view.dom.querySelector<HTMLElement>(`.qb[data-quote-block="${id}"]`);
    const pane = el?.closest<HTMLElement>('.cmp-scroll');
    if (!el || !pane) return;
    pane.scrollTop += el.getBoundingClientRect().top - top;
  };
  go();
  requestAnimationFrame(go);
  for (const ms of [150, 400]) setTimeout(go, ms);
}

// Several parts picked together: dragged along their bar (or ⇧-clicked there), or a picked
// part's run extended with ⇧↑ / ⇧↓. `anchor` and `head` are parts' positions.
interface Run {
  anchor: number;
  head: number;
}
const runKey = new PluginKey<Run | null>('quoteRun');
const runOf = (state: EditorState) => runKey.getState(state) ?? null;
/** The run's parts. */
function runParts(state: EditorState, run: Run) {
  const [lo, hi] = run.anchor <= run.head ? [run.anchor, run.head] : [run.head, run.anchor];
  return quoteParts(state.doc).filter((q) => q.pos >= lo && q.pos <= hi);
}
/** The pointer picked last (a click, a drag along the bars), not the keyboard: a picked part
 *  isn't outlined then, as a focus ring shows only for the keyboard. Any key in the editor
 *  shows it again. */
function byPointer(view: EditorView): void {
  view.dom.classList.add('qb-pointer');
}

/** Pick the parts from `anchor` to `head` (the head picked, for the keyboard). */
function setRun(view: EditorView, run: Run | null): void {
  let tr = view.state.tr.setMeta(runKey, run);
  if (run) tr = tr.setSelection(NodeSelection.create(view.state.doc, run.head));
  view.dispatch(tr);
}
/** Take out the run's parts (and the empty lines among them; what was written stays). */
function removeRun(view: EditorView): boolean {
  const run = runOf(view.state);
  if (!run) return false;
  const parts = runParts(view.state, run);
  if (!parts.length) return false;
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  const tr = pruneBetween(view.state.tr.setMeta(runKey, null), first.pos, last.pos + last.node.nodeSize);
  view.dispatch(tr);
  view.focus();
  return true;
}
/** The part before or after the one at `pos`. */
function nextPart(state: EditorState, pos: number, dir: 1 | -1): number | null {
  const parts = quoteParts(state.doc);
  const i = parts.findIndex((q) => q.pos === pos);
  return parts[i + dir]?.pos ?? null;
}

let seq = 0;
/** A block id, unique in its draft. */
/** Esc keys that let go of parts picked together: the composer doesn't close for them. (Not
 *  `defaultPrevented`: ProseMirror prevents every Esc in the editor.) */
export const lettingGo = new WeakSet<Event>();

export const blockId = () => `q${Date.now().toString(36)}${(seq++).toString(36)}`;

/** In the block's frame: its own margins only, at the composer's width. */
const BLOCK_FRAME_CSS = 'html{overflow:hidden}body{padding:0}';

const QUOTE_BLOCK = 'quoteBlock';

export const QuoteBlock = Node.create<QuoteBlockOptions>({
  name: QUOTE_BLOCK,
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,

  addOptions() {
    return { html: () => undefined, css: () => '', remote: () => false, add: () => {}, attribution: () => null, fold: () => {} };
  },

  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-quote-block'),
        renderHTML: (attrs) => ({ 'data-quote-block': attrs.id }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'blockquote[data-quote-block]', priority: 100 }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['blockquote', HTMLAttributes];
  },

  addKeyboardShortcuts() {
    return {
      // A block picked (clicked, or reached with the arrows): Enter answers under it.
      Enter: ({ editor }) => {
        const { selection } = editor.state;
        const node = (selection as { node?: { type: { name: string } } }).node;
        if (node?.type.name !== this.name) return false;
        return answerAfter(editor.view, selection.to);
      },
    };
  },

  addProseMirrorPlugins() {
    const opts = this.options;
    return [
      // ••• above the quote (where it was when the quote was folded): folds it again.
      new Plugin({
        props: {
          decorations(state) {
            const at = quoteStart(state.doc, opts.attribution());
            if (at == null) return null;
            const pill = Decoration.widget(
              at,
              () => {
                const wrap = document.createElement('div');
                wrap.className = 'qb-fold';
                wrap.contentEditable = 'false';
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'quote-pill qb-fold-btn';
                b.textContent = '•••';
                b.title = t('quoteBlock.hide');
                b.setAttribute('aria-label', t('quoteBlock.hide'));
                b.addEventListener('mousedown', (e) => e.preventDefault());
                b.addEventListener('click', (e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  opts.fold();
                });
                wrap.append(b);
                return wrap;
              },
              { side: -1, key: 'qb-fold', ignoreSelection: true, stopEvent: () => true },
            );
            return DecorationSet.create(state.doc, [pill]);
          },
        },
      }),
      new Plugin<Run | null>({
        key: runKey,
        state: {
          init: () => null,
          apply(tr, run) {
            const meta = tr.getMeta(runKey) as Run | null | undefined;
            if (meta !== undefined) return meta;
            if (!run) return null;
            if (tr.docChanged) {
              const a = tr.mapping.mapResult(run.anchor);
              const h = tr.mapping.mapResult(run.head);
              const ok = (p: number) => tr.doc.nodeAt(p)?.type.name === QUOTE_BLOCK;
              return !a.deleted && !h.deleted && ok(a.pos) && ok(h.pos) ? { anchor: a.pos, head: h.pos } : null;
            }
            // Something else picked (a click, the arrows): the run ends.
            return tr.selectionSet ? null : run;
          },
        },
        props: {
          decorations(state) {
            const run = runOf(state);
            if (!run) return null;
            const parts = runParts(state, run);
            const last = parts[parts.length - 1];
            return DecorationSet.create(
              state.doc,
              parts.map((q) =>
                Decoration.node(q.pos, q.pos + q.node.nodeSize, { class: q === last ? 'qb-run qb-run-last' : 'qb-run' }, { run: q === last ? parts.length : 0 }),
              ),
            );
          },
          handleKeyDown(view, e) {
            view.dom.classList.remove('qb-pointer');
            const run = runOf(view.state);
            if (run && (e.key === 'Delete' || e.key === 'Backspace')) return removeRun(view);
            if (run && e.key === 'Escape') {
              lettingGo.add(e);
              setRun(view, null);
              return true;
            }
            // ↑ / ↓ from a picked part to the part next to it: straight there, not first to the
            // gap between them (Enter on a part answers under it already). Next to a line of
            // text, the editor's own (into it).
            if (!e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.metaKey && !e.ctrlKey && !e.altKey) {
              const sel = view.state.selection;
              if (!(sel instanceof NodeSelection) || sel.node.type.name !== QUOTE_BLOCK) return false;
              const down = e.key === 'ArrowDown';
              const $at = view.state.doc.resolve(down ? sel.to : sel.from);
              const next = down ? $at.nodeAfter : $at.nodeBefore;
              if (next?.type.name !== QUOTE_BLOCK) return false;
              const to = down ? sel.to : sel.from - next.nodeSize;
              view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, to)));
              (view.nodeDOM(to) as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
              return true;
            }
            // ⇧↑ / ⇧↓ from a picked part (or a run): one more part.
            if (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.metaKey && !e.ctrlKey && !e.altKey) {
              const sel = view.state.selection;
              const picked = sel instanceof NodeSelection && sel.node.type.name === QUOTE_BLOCK ? sel.from : null;
              const from = run ?? (picked != null ? { anchor: picked, head: picked } : null);
              if (!from) return false;
              const head = nextPart(view.state, from.head, e.key === 'ArrowDown' ? 1 : -1);
              if (head != null) {
                setRun(view, { anchor: from.anchor, head });
                // The new head in view (only as far as needed).
                (view.nodeDOM(head) as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
              }
              return true;
            }
            return false;
          },
        },
      }),
    ];
  },

  addNodeView() {
    const opts = this.options;
    return ({ node, getPos, editor }) => {
      const id = node.attrs.id as string;
      const html = opts.html(id) ?? '';
      const dom = document.createElement('div');
      dom.className = 'qb';
      dom.contentEditable = 'false';
      dom.setAttribute('data-quote-block', id);
      const frame = document.createElement('div');
      frame.className = 'qb-frame';
      const tools = document.createElement('div');
      tools.className = 'qb-tools';
      const pos = () => (typeof getPos === 'function' ? getPos() : undefined);
      // × at its top right (on hover): leave this part out.
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'qb-close';
      close.title = t('quoteBlock.removePartTitle');
      close.setAttribute('aria-label', t('quoteBlock.removePart'));
      close.addEventListener('mousedown', (e) => e.preventDefault());
      close.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const p = pos();
        if (p != null) editor.view.dispatch(editor.state.tr.delete(p, p + node.nodeSize));
      });
      const disposeIcon = render(() => <CloseIcon size={10} />, close);
      // Several parts picked together: at the bottom right of the last of them, as Remove
      // above / below are on the line.
      const runTools = document.createElement('div');
      runTools.className = 'qb-run-tools';
      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'qb-run-btn';
      runBtn.textContent = t('quoteBlock.removeSelected');
      runTools.append(runBtn);
      runBtn.addEventListener('mousedown', (e) => e.preventDefault());
      runBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        removeRun(editor.view);
      });
      tools.append(close);
      // The quote bar at its left: drag along it to pick several parts, ⇧-click to pick from
      // the part picked to this one.
      const bar = document.createElement('div');
      bar.className = 'qb-bar';
      bar.title = t('quoteBlock.barTitle');
      bar.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const p = pos();
        if (p == null) return;
        const view = editor.view;
        byPointer(view);
        const sel = view.state.selection;
        const was = runOf(view.state);
        const picked = sel instanceof NodeSelection && sel.node.type.name === QUOTE_BLOCK ? sel.from : null;
        const anchor = e.shiftKey ? (was?.anchor ?? picked ?? p) : p;
        setRun(view, { anchor, head: p });
        // Which part the pointer is over (frames don't pass the pointer on while dragging).
        const partAt = (y: number) => {
          let best: number | null = null;
          for (const q of quoteParts(view.state.doc)) {
            const el = view.nodeDOM(q.pos) as HTMLElement | null;
            if (!el) continue;
            const r = el.getBoundingClientRect();
            if (best == null || y >= r.top) best = q.pos;
            if (y < r.bottom) break;
          }
          return best;
        };
        view.dom.classList.add('qb-dragging');
        let lastY = e.clientY;
        const pane = dom.closest<HTMLElement>('.cmp-scroll');
        const follow = () => {
          // (Past the pane's edge: the part at its edge, not one out of sight.)
          const r = pane?.getBoundingClientRect();
          const head = partAt(r ? Math.max(r.top + 1, Math.min(r.bottom - 1, lastY)) : lastY);
          const run = runOf(view.state);
          if (head != null && run && head !== run.head) setRun(view, { anchor: run.anchor, head });
        };
        const move = (m: MouseEvent) => {
          lastY = m.clientY;
          follow();
        };
        // Near the pane's top or bottom edge (or past it), it scrolls, faster the closer to it
        // or the further past, and the run follows: so it can go on past what's in view.
        const EDGE = 40;
        let raf = 0;
        const scroll = () => {
          if (pane) {
            const r = pane.getBoundingClientRect();
            const over = lastY < r.top + EDGE ? lastY - (r.top + EDGE) : lastY > r.bottom - EDGE ? lastY - (r.bottom - EDGE) : 0;
            if (over) {
              const before = pane.scrollTop;
              pane.scrollTop += Math.sign(over) * Math.min(30, 2 + Math.abs(over) / 3);
              if (pane.scrollTop !== before) follow();
            }
          }
          raf = requestAnimationFrame(scroll);
        };
        raf = requestAnimationFrame(scroll);
        const up = () => {
          cancelAnimationFrame(raf);
          view.dom.classList.remove('qb-dragging');
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          view.focus();
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      });
      // Where a click would answer: a line at the nearest place the block can be split, as the
      // pointer moves over it (`cutPoints`), and under it after its last line.
      const cut = document.createElement('div');
      cut.className = 'qb-cut';
      cut.hidden = true;
      // At its left end, Insert reply: what a click anywhere on the part does too.
      const insert = document.createElement('button');
      insert.type = 'button';
      insert.className = 'qb-cut-insert';
      insert.textContent = t('quoteBlock.insertReply');
      insert.title = t('quoteBlock.insertReplyTitle');
      insert.addEventListener('mousedown', (e) => e.preventDefault());
      insert.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!nearest) return;
        cut.hidden = true;
        answerAt(nearest.at, nearest.y, frame.getBoundingClientRect().top + nearest.y);
      });
      cut.append(insert);
      // At its right end: cut there and leave out all of the quote above, or below. (Over
      // them the frame gets no pointer, so the line stays where it is.)
      const cutTools = document.createElement('div');
      cutTools.className = 'qb-cut-tools';
      for (const [drop, label, tip] of [
        ['above', t('quoteBlock.removeAbove'), t('quoteBlock.removeAboveTitle')],
        ['below', t('quoteBlock.removeBelow'), t('quoteBlock.removeBelowTitle')],
      ] as const) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.title = tip;
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (nearest) prune(nearest.at, nearest.y, drop);
        });
        cutTools.append(b);
      }
      cut.append(cutTools);
      dom.append(bar, frame, cut, tools, runTools);

      /** Split the block at `at` (`y` down its frame) and answer between the halves; null:
       *  answer under it. */
      const answerAt = (at: CutPoint | null, y: number, anchor: number) => {
        const p = pos();
        if (p == null) return;
        const halves = at ? splitAt(html, at) : null;
        if (!halves) return answerAfter(editor.view, p + node.nodeSize, anchor);
        const ids = halves.map(() => blockId());
        // The halves start at the heights they had in the whole, so nothing moves while their
        // frames load (and the line to write in stays where it was scrolled to).
        const whole = frame.getBoundingClientRect().height;
        sizeHint.set(ids[0]!, y);
        sizeHint.set(ids[1]!, Math.max(24, whole - y));
        opts.add({ [ids[0]!]: halves[0], [ids[1]!]: halves[1] });
        const { schema } = editor.state;
        const type = schema.nodes[QuoteBlock.name]!;
        const first = type.create({ id: ids[0] });
        let tr = editor.state.tr.replaceWith(p, p + node.nodeSize, [first, schema.nodes.paragraph!.create(), type.create({ id: ids[1] })]);
        tr = tr.setSelection(TextSelection.create(tr.doc, p + first.nodeSize + 1));
        editor.view.dispatch(tr);
        editor.view.focus();
        reveal(editor.view, anchor);
      };

      /** Cut at `at` (`y` down the frame; null: under its last line) and leave out the quote's
       *  parts on the `drop` side, with the empty lines among them (what was written stays). */
      const prune = (at: CutPoint | null, y: number, drop: 'above' | 'below') => {
        const p = pos();
        if (p == null) return;
        cut.hidden = true;
        const view = editor.view;
        const type = view.state.schema.nodes[QuoteBlock.name]!;
        const halves = at ? splitAt(html, at) : null;
        const keptHtml = halves ? halves[drop === 'below' ? 0 : 1] : null;
        const whole = frame.getBoundingClientRect().height;
        const lineTop = frame.getBoundingClientRect().top + y;
        let tr = view.state.tr.setMeta(runKey, null);
        let kept: PMNode | null = drop === 'below' ? node : null;
        if (keptHtml != null) {
          const kid = blockId();
          sizeHint.set(kid, drop === 'below' ? y : Math.max(24, whole - y));
          opts.add({ [kid]: keptHtml });
          kept = type.create({ id: kid });
          tr = tr.replaceWith(p, p + node.nodeSize, kept);
        }
        const parts = quoteParts(tr.doc);
        if (drop === 'below') {
          const end = p + (kept ?? node).nodeSize;
          const last = parts[parts.length - 1];
          if (last && last.pos >= end) pruneBetween(tr, end, last.pos + last.node.nodeSize);
        } else {
          // Under its last line: this part goes too.
          const end = kept ? p : p + node.nodeSize;
          const first = parts[0];
          if (first && first.pos < end) pruneBetween(tr, first.pos, end);
        }
        view.dispatch(tr);
        view.focus();
        // The kept part stays where the line was.
        if (drop === 'above' && kept) holdAt(view, kept.attrs.id as string, lineTop);
      };

      let points: { y: number; at: CutPoint | null }[] | null = null;
      let nearest: { y: number; at: CutPoint | null } | null = null;
      const watch = (f: HTMLIFrameElement) => {
        const doc = f.contentDocument;
        if (!doc) return;
        doc.documentElement.style.cursor = 'pointer';
        const show = (e: MouseEvent) => {
          // Parts picked together: no line (the run's own button says what a click does).
          if (runOf(editor.state)) {
            cut.hidden = true;
            return;
          }
          // (Worked out when the pointer comes in: the frame's layout is settled by then.)
          points ??= [...cutPoints(doc), { y: doc.documentElement.getBoundingClientRect().height, at: null }];
          nearest = points.reduce((a, b) => (Math.abs(b.y - e.clientY) < Math.abs(a.y - e.clientY) ? b : a));
          cut.style.top = `${f.offsetTop + nearest.y}px`;
          cut.hidden = false;
        };
        doc.addEventListener('mousemove', show);
        // A click answers there (not following a link: the quote is to answer, here).
        doc.addEventListener(
          'click',
          (e) => {
            e.preventDefault();
            e.stopPropagation();
            // Parts picked together: a click lets them go (it doesn't answer).
            if (runOf(editor.state)) {
              byPointer(editor.view);
              return setRun(editor.view, null);
            }
            show(e);
            cut.hidden = true;
            // (Where the line was on screen: the reply opens there.)
            if (nearest) answerAt(nearest.at, nearest.y, f.getBoundingClientRect().top + nearest.y);
          },
          true,
        );
      };
      // Made once: the block never changes (a split makes new ones), so the frame never reloads.
      const doc = buildSrcdoc(`<style>${opts.css()}</style>${stamp(html)}`, opts.remote(), BLOCK_FRAME_CSS);
      const remote = opts.remote();
      const floor = sizeHint.get(id) ?? 24;
      sizeHint.delete(id);
      const dispose = render(() => <AutoHeightFrame doc={doc} remote={remote} floor={floor} onLoad={watch} />, frame);
      // The line shows only while the pointer is over this block (the frame's own document
      // never gets a leave event), and where to cut is worked out again each time it comes in.
      dom.addEventListener('mouseenter', () => (points = null));
      dom.addEventListener('mouseleave', () => (cut.hidden = true));
      return {
        dom,
        // The same part (the run's decorations come and go): say how many the run has.
        update: (n: PMNode, decorations: readonly Decoration[]) => {
          if (n.type !== node.type || n.attrs.id !== id) return false;
          const n2 = decorations.map((d) => (d as Decoration & { spec: { run?: number } }).spec.run ?? 0).find((k) => k > 0);
          runBtn.title = n2 ? t('quoteBlock.selectedTitle', { count: n2 }) : '';
          return true;
        },
        destroy: () => {
          dispose();
          disposeIcon();
        },
        // The buttons and the bar are the block's own; the frame's events aren't the editor's.
        stopEvent: (e) => (e.target as Element | null)?.closest?.('.qb-tools, .qb-cut-insert, .qb-cut-tools, .qb-run-tools, .qb-bar') != null,
        ignoreMutation: () => true,
      };
    };
  },
});

/** An empty paragraph at `at` (just under a block, unless one is there already), with the
 *  cursor in it. */
function answerAfter(view: import('@tiptap/pm/view').EditorView, at: number, anchor: number | null = null): boolean {
  const { state } = view;
  const next = state.doc.resolve(at).nodeAfter;
  let tr = state.tr;
  if (!(next?.type.name === 'paragraph' && next.content.size === 0)) {
    tr = tr.insert(at, state.schema.nodes.paragraph!.create());
  }
  tr = tr.setSelection(TextSelection.create(tr.doc, at + 1));
  view.dispatch(tr);
  view.focus();
  reveal(view, anchor);
  return true;
}
