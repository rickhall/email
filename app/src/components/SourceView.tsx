import { createEffect, createResource, createSignal, For, Index, on, onCleanup, Show } from 'solid-js';
import { api, errorMessage } from '../api';
import { startAi, type AiRun } from '../lib/ai';
import { fencedParts } from '../lib/textParts';
import { CloseIcon } from './Icons';
import { FindField } from './FindBar';
import { findPattern } from '../lib/findInMessage';
import { matchRanges } from '../lib/bodyMarks';
import { showToast } from './Toast';
import { Modal } from './Modal';
import { platform } from '../lib/platform';
import { t } from '../locales';

// A message's source (View › Show Source, ⌥⌘U, or right-click a message): the whole message as
// sent, headers first; and questions about it to Claude ("why wasn't this marked as spam?"),
// answered from the headers (the user's own API key; only when asked). Ctrl/⌘+F finds in it,
// as in the reader: the matches painted as CSS highlights (`src-find-hit`, the current one
// `src-find-current`), Enter / Shift+Enter from one to the next, Esc closes the find first.

const [open, setOpen] = createSignal<number | null>(null);
export function openSource(messageId: number | null | undefined): void {
  if (messageId != null) setOpen(messageId);
}

const QUESTIONS = [t('sourceView.questions.spam'), t('sourceView.questions.genuine'), t('sourceView.questions.sender')];

/** The source as Claude gets it: every header, and the start of the body. */
function forAi(source: string): string {
  const split = source.search(/\r?\n\r?\n/);
  const head = split < 0 ? source : source.slice(0, split);
  const body = split < 0 ? '' : source.slice(split);
  const room = Math.max(4000, 60_000 - head.length);
  return head.slice(0, 60_000) + (body.length > room ? `${body.slice(0, room)}\n[… ${body.length - room} more characters not shown]` : body);
}

function SourceDialog(props: { id: number; onClose: () => void }) {
  const [source] = createResource(() => props.id, (id) => api.messageSource(id));
  const [ai] = createResource(() => api.aiStatus().catch(() => null));
  const [question, setQuestion] = createSignal('');
  const [answer, setAnswer] = createSignal('');
  const [asking, setAsking] = createSignal(false);
  const [msg, setMsg] = createSignal<string | null>(null);
  let run: AiRun | null = null;
  onCleanup(() => run?.cancel());
  // (Esc stops a question being answered first.)
  const onEscape = () => (asking() ? run?.cancel() : finding() ? closeFinding() : props.onClose());

  // ---- find in the source
  const [finding, setFinding] = createSignal(false);
  const [findText, setFindText] = createSignal('');
  const [findPos, setFindPos] = createSignal({ index: 0, total: 0 });
  let pre: HTMLPreElement | undefined;
  let hits: Range[] = [];
  const highlight = (name: string, priority = 0): Highlight | undefined => {
    const reg = typeof CSS !== 'undefined' ? CSS.highlights : undefined;
    if (!reg || typeof Highlight === 'undefined') return undefined;
    let h = reg.get(name);
    if (!h) {
      h = new Highlight();
      h.priority = priority;
      reg.set(name, h);
    }
    return h;
  };
  const clearFind = () => {
    highlight('src-find-hit')?.clear();
    highlight('src-find-current', 1)?.clear();
    hits = [];
  };
  onCleanup(clearFind);
  /** Paint the matches in view (and a screen above and below): a source can have thousands
   *  ("m" in a big one), and painting them all makes each key wait. Looked for by position, as
   *  they're in the source's order. */
  function paint() {
    const hl = highlight('src-find-hit');
    hl?.clear();
    if (!hl || !pre || !hits.length) return;
    const box = pre.getBoundingClientRect();
    const top = box.top - box.height;
    const bottom = box.bottom + box.height;
    let lo = 0;
    let hi = hits.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (hits[mid]!.getBoundingClientRect().bottom < top) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < hits.length; i++) {
      const r = hits[i]!;
      if (r.getBoundingClientRect().top > bottom) break;
      hl.add(r);
    }
  }
  let painting = 0;
  const repaint = () => {
    if (painting || !hits.length) return;
    painting = requestAnimationFrame(() => {
      painting = 0;
      paint();
    });
  };
  onCleanup(() => cancelAnimationFrame(painting));

  /** Show match `index` as the current one, scrolled into the middle when it's out of view. */
  function findAt(index: number) {
    const total = hits.length;
    const i = total ? ((index % total) + total) % total : 0;
    setFindPos({ index: i, total });
    const cur = highlight('src-find-current', 1);
    cur?.clear();
    const r = hits[i];
    if (!r || !pre) return;
    cur?.add(r);
    const rect = r.getBoundingClientRect();
    const box = pre.getBoundingClientRect();
    if (rect.top < box.top + 24 || rect.bottom > box.bottom - 24) pre.scrollTop += rect.top - (box.top + box.height / 2);
    paint();
  }
  // Looked for once typing pauses: not for each letter of a word.
  let typing: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(typing));
  createEffect(
    on([finding, findText, source], ([open, text]) => {
      clearTimeout(typing);
      if (!open || !text || !pre || !source()) {
        clearFind();
        setFindPos({ index: 0, total: 0 });
        return;
      }
      typing = setTimeout(() => {
        clearFind();
        hits = matchRanges(pre!, findPattern(text));
        findAt(0);
      }, 150);
    }),
  );
  function openFinding() {
    setFinding(true);
    queueMicrotask(() => {
      const el = document.querySelector<HTMLInputElement>('.src-find input');
      el?.focus();
      el?.select();
    });
  }
  function closeFinding() {
    setFinding(false);
    pre?.focus({ preventScroll: true });
  }

  const subject = () => /^subject:[ \t]*(.*(?:\r?\n[ \t].*)*)/im.exec(source() ?? '')?.[1]?.replace(/\r?\n[ \t]+/g, ' ') ?? '';

  async function ask(q = question()) {
    const src = source();
    if (!q.trim() || !src || asking()) return;
    setQuestion(q);
    setAnswer('');
    setMsg(null);
    setAsking(true);
    try {
      run = await startAi({ kind: 'ask', question: q }, { me: '', subject: '', to: [], original: forAi(src), draft: '', instruction: '' }, setAnswer);
      const o = await run.done;
      if (o.refused) setMsg(t('sourceView.declined'));
    } catch (e) {
      const m = errorMessage(e);
      if (m !== 'Stopped.') setMsg(m);
    } finally {
      run = null;
      setAsking(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(source() ?? '');
      showToast({ kind: 'ok', text: t('sourceView.copied'), ms: 2000 });
    } catch (e) {
      showToast({ kind: 'error', text: errorMessage(e) });
    }
  }

  return (
    <Modal
      label={t('sourceView.label')}
      class="source-view"
      onClose={props.onClose}
      onEscape={onEscape}
      onKeyDown={(e) => {
        if ((platform === 'macos' ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
          e.preventDefault();
          openFinding();
        }
      }}
      focusCard
    >
      <header class="modal-head src-head">
        <h2 title={subject()}>{subject() ? t('sourceView.titleSubject', { subject: subject() }) : t('sourceView.title')}</h2>
        <span class="src-head-btns">
          <button class="btn secondary" disabled={!source()} onClick={() => void copy()}>
            {t('sourceView.copy')}
          </button>
          <button class="icon-btn" aria-label={t('sourceView.close')} title={t('sourceView.closeTitle')} onClick={() => props.onClose()}>
            <CloseIcon />
          </button>
        </span>
      </header>
      <Show when={!source.error} fallback={<p class="st-status error">{errorMessage(source.error)}</p>}>
        <div class="src-body">
          <pre class="src-text" tabIndex={0} aria-label={t('sourceView.text')} ref={pre} onScroll={repaint}>
            {source() ?? t('sourceView.loading')}
          </pre>
          <Show when={finding()}>
            <FindField class="src-find" label={t('sourceView.find')} text={findText()} onText={setFindText} pos={findPos()} onStep={(d) => findAt(findPos().index + d)} onClose={closeFinding} />
          </Show>
        </div>
      </Show>
      <section class="src-ask" aria-label={t('sourceView.ask')}>
        <Show
          when={ai()?.configured}
          fallback={<p class="st-muted src-note">{t('sourceView.needKey')}</p>}
        >
          <div class="src-chips">
            <For each={QUESTIONS}>
              {(q) => (
                <button class="chip-toggle" disabled={asking() || !source()} onClick={() => void ask(q)}>
                  {q}
                </button>
              )}
            </For>
          </div>
          <form
            class="src-form"
            onSubmit={(e) => {
              e.preventDefault();
              void ask();
            }}
          >
            <input
              class="st-input"
              type="text"
              placeholder={t('sourceView.placeholder')}
              aria-label={t('sourceView.question')}
              value={question()}
              onInput={(e) => setQuestion(e.currentTarget.value)}
            />
            <Show
              when={!asking()}
              fallback={
                <button class="btn secondary" type="button" onClick={() => run?.cancel()}>
                  {t('sourceView.stop')}
                </button>
              }
            >
              <button class="btn primary" type="submit" disabled={!question().trim() || !source()}>
                {t('sourceView.askButton')}
              </button>
            </Show>
          </form>
          <Show when={asking() || answer() || msg()}>
            <div class="src-answer" aria-live="polite">
              <Show when={answer()} fallback={<span class="st-muted">{asking() ? t('sourceView.reading') : ''}</span>}>
                {/* What Claude fences as code (quoted headers, say) shows as code. */}
                {/* (By position: as the answer streams in, the parts there stay, and grow.) */}
                <Index each={fencedParts(answer())}>
                  {(p) => (
                    <Show when={p().code} fallback={<div>{p().text}</div>}>
                      <pre class="src-answer-code">{p().text}</pre>
                    </Show>
                  )}
                </Index>
              </Show>
              <Show when={msg()}>
                <p class="st-status error">{msg()}</p>
              </Show>
            </div>
          </Show>
          <p class="st-muted src-note">{t('sourceView.privacy')}</p>
        </Show>
      </section>
    </Modal>
  );
}

export function SourceHost() {
  return (
    <Show when={open()} keyed>
      {(id) => <SourceDialog id={id} onClose={() => setOpen(null)} />}
    </Show>
  );
}
