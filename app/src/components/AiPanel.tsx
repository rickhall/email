import { Select } from './Select';
import { createResource, createSignal, For, onCleanup, Show } from 'solid-js';
import { api, errorMessage, type AiRequest, type AiTask } from '../api';
import { startAi, type AiRun } from '../lib/ai';
import { clipOriginal, htmlToText, textToHtml } from '../lib/aiText';
import { CloseIcon } from './Icons';
import { t } from '../locales';

// Writing help in the composer: say what to write (a reply, a new message), or have what's
// written rewritten. The answer shows here as it's written; nothing changes in the message
// until "Use this".

const STYLES: { style: Extract<AiTask, { kind: 'rewrite' }>['style']; label: string }[] = [
  { style: 'improve', label: t('aiPanel.styles.improve') },
  { style: 'shorter', label: t('aiPanel.styles.shorter') },
  { style: 'formal', label: t('aiPanel.styles.formal') },
  { style: 'friendly', label: t('aiPanel.styles.friendly') },
  { style: 'proofread', label: t('aiPanel.styles.proofread') },
];
/** The languages to translate into: Claude is told the English name, the menu shows the window's. */
const LANGUAGES = [
  { value: 'English', label: t('aiPanel.languages.english') },
  { value: 'Swedish', label: t('aiPanel.languages.swedish') },
  { value: 'German', label: t('aiPanel.languages.german') },
  { value: 'French', label: t('aiPanel.languages.french') },
  { value: 'Spanish', label: t('aiPanel.languages.spanish') },
  { value: 'Danish', label: t('aiPanel.languages.danish') },
  { value: 'Norwegian', label: t('aiPanel.languages.norwegian') },
  { value: 'Finnish', label: t('aiPanel.languages.finnish') },
  { value: 'Dutch', label: t('aiPanel.languages.dutch') },
];

const parse = (h: string) => new DOMParser().parseFromString(h, 'text/html');

export function AiPanel(props: {
  mode: 'new' | 'reply' | 'replyAll' | 'forward';
  /** who's writing, what to whom, what's written (HTML), and the original (HTML) */
  context: () => { me: string; subject: string; to: string[]; html: string; quoteHtml: string | null };
  /** Put the result in the message (replacing what's written). */
  onUse: (html: string) => void;
  onClose: () => void;
}) {
  const [status] = createResource(() => api.aiStatus().catch(() => null));
  const [instruction, setInstruction] = createSignal('');
  const [text, setText] = createSignal('');
  const [running, setRunning] = createSignal(false);
  const [msg, setMsg] = createSignal<string | null>(null);
  const [lastTask, setLastTask] = createSignal<AiTask | null>(null);
  let run: AiRun | null = null;
  onCleanup(() => run?.cancel());

  const replying = () => props.mode === 'reply' || props.mode === 'replyAll';
  const hasDraft = () => htmlToText(props.context().html, parse).length > 0;

  async function go(task: AiTask) {
    if (running()) return;
    const c = props.context();
    const request: AiRequest = {
      me: c.me,
      subject: c.subject,
      to: c.to,
      original: c.quoteHtml ? clipOriginal(htmlToText(c.quoteHtml, parse)) : null,
      draft: htmlToText(c.html, parse),
      instruction: instruction(),
    };
    setLastTask(task);
    setText('');
    setMsg(null);
    setRunning(true);
    try {
      run = await startAi(task, request, setText);
      const o = await run.done;
      if (o.refused) setMsg(t('aiPanel.declined'));
      else if (o.truncated) setMsg(t('aiPanel.cutShort'));
    } catch (e) {
      const m = errorMessage(e);
      if (m !== 'Stopped.') setMsg(m);
    } finally {
      run = null;
      setRunning(false);
    }
  }

  const write = () => go(replying() ? { kind: 'reply' } : { kind: 'compose' });

  return (
    <div class="ai-panel" role="region" aria-label={t('aiPanel.label')} onMouseDown={(e) => e.stopPropagation()}>
      <div class="ai-head">
        <span class="ai-title">{t('aiPanel.title')}</span>
        <button class="icon-btn" aria-label={t('aiPanel.close')} title={t('aiPanel.closeTitle')} onClick={() => props.onClose()}>
          <CloseIcon size={12} />
        </button>
      </div>
      <Show
        when={status() === undefined || status()?.configured}
        fallback={
          <p class="ai-note">
            {t('aiPanel.needKey')}
          </p>
        }
      >
        <div class="ai-ask">
          <textarea
            ref={(el) => queueMicrotask(() => el.focus())}
            class="ai-input"
            rows={2}
            placeholder={
              replying()
                ? t('aiPanel.placeholderReply')
                : hasDraft()
                  ? t('aiPanel.placeholderMore')
                  : t('aiPanel.placeholderNew')
            }
            aria-label={t('aiPanel.instruction')}
            value={instruction()}
            onInput={(e) => setInstruction(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void write();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                if (running()) run?.cancel();
                else props.onClose();
              }
            }}
          />
          <button class="btn primary ai-go" disabled={running() || (!replying() && !instruction().trim())} onClick={() => void write()}>
            {replying() ? t('aiPanel.writeReply') : t('aiPanel.write')}
          </button>
        </div>
        <Show when={hasDraft()}>
          <div class="ai-chips" role="group" aria-label={t('aiPanel.rewriteLabel')}>
            <span class="ai-chips-label">{t('aiPanel.rewrite')}</span>
            <For each={STYLES}>
              {(s) => (
                <button class="chip-toggle ai-chip" disabled={running()} onClick={() => void go({ kind: 'rewrite', style: s.style })}>
                  {s.label}
                </button>
              )}
            </For>
            <Select
              class="ai-lang chip-toggle ai-chip"
              variant="plain"
              label={t('aiPanel.translateInto')}
              action
              placeholder={t('aiPanel.translate')}
              heading={t('aiPanel.translateInto')}
              disabled={running()}
              value={null}
              options={LANGUAGES}
              onChange={(language) => void go({ kind: 'translate', language })}
            />
          </div>
        </Show>
        <Show when={running() || text() || msg()}>
          <div class="ai-result" aria-live="polite">
            <Show when={text()} fallback={<Show when={running()}><span class="ai-wait">{t('aiPanel.writing')}</span></Show>}>
              <div class="ai-text">{text()}</div>
            </Show>
            <Show when={msg()}>
              <p class="ai-msg">{msg()}</p>
            </Show>
          </div>
          <div class="ai-actions">
            <Show
              when={!running()}
              fallback={
                <button class="btn secondary" onClick={() => run?.cancel()}>
                  {t('aiPanel.stop')}
                </button>
              }
            >
              <Show when={lastTask()}>
                {(task) => (
                  <button class="btn secondary" onClick={() => void go(task())}>
                    {t('aiPanel.tryAgain')}
                  </button>
                )}
              </Show>
              <Show when={text().trim()}>
                <button
                  class="btn primary"
                  onClick={() => {
                    props.onUse(textToHtml(text()));
                    props.onClose();
                  }}
                >
                  {hasDraft() ? t('aiPanel.replace') : t('aiPanel.use')}
                </button>
              </Show>
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  );
}
