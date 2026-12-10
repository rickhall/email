import { createSignal, For, onCleanup, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import type { SenderCheck } from '../types';
import { ShieldAlertIcon, ShieldCheckIcon, ShieldIcon } from './Icons';
import { t } from '../locales';

// Whether a message is from who it says (#104): a shield at the top right of the reader, from the
// checks the account's server made as it arrived. Hovering (or focusing) it explains in plain
// words, then each check by name. Its slot is always there, so nothing moves when it shows.

/** A check's result in words: passed, failed or nothing to say. */
const outcome = (r: string | null): 'pass' | 'fail' | 'none' => {
  const v = r?.toLowerCase() ?? '';
  if (v === 'pass') return 'pass';
  if (v === 'fail' || v === 'softfail' || v === 'hardfail' || v === 'permerror') return 'fail';
  return 'none';
};

/** What the shield shows. The checks prove only the address (a phisher's own domain passes
 *  them), so green needs more than that: not in Spam, and not a name that doesn't fit its domain
 *  from somewhere the user has never had mail from nor written to. */
export type Level = 'verified' | 'neutral' | 'caution' | 'danger';
export function levelOf(c: SenderCheck): Level {
  if (c.state === 'failed') return 'danger';
  if (c.inSpam || stranger(c)) return 'caution';
  return c.state === 'verified' ? 'verified' : 'neutral';
}
const stranger = (c: SenderCheck) => !c.nameFits && !c.writtenTo && c.earlier === 0;

export function SenderCheckMark(props: { check: SenderCheck | null | undefined; name: string | null | undefined }) {
  const [tip, setTip] = createSignal<{ top: number; right: number } | null>(null);
  let btn: HTMLButtonElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = (wait: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      setTip({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
    }, wait);
  };
  const close = () => {
    clearTimeout(timer);
    setTip(null);
  };
  onCleanup(() => clearTimeout(timer));
  const title = (c: SenderCheck) => {
    const d = { domain: c.domain };
    if (c.state === 'failed') return t('senderCheck.failed', d);
    if (c.inSpam) return t('senderCheck.spam');
    if (stranger(c)) return t('senderCheck.stranger');
    return c.state === 'verified' ? t('senderCheck.verified', d) : t('senderCheck.notVerified');
  };
  /** The plain words: what's wrong first, then what the checks say. */
  const texts = (c: SenderCheck): string[] => {
    const d = { domain: c.domain };
    if (c.state === 'failed') return [t('senderCheck.failedText', d)];
    const out: string[] = [];
    if (c.inSpam) out.push(t('senderCheck.spamText'));
    if (stranger(c)) out.push(t('senderCheck.strangerText', { name: props.name ?? '', domain: c.domain }));
    out.push(c.state === 'verified' ? t('senderCheck.verifiedText', d) : t('senderCheck.notVerifiedText', d));
    return out;
  };
  const history = (c: SenderCheck) =>
    [c.earlier === 0 ? t('senderCheck.first', { domain: c.domain }) : t('senderCheck.earlier', { count: c.earlier, domain: c.domain }), c.writtenTo ? t('senderCheck.writtenTo') : '']
      .filter(Boolean)
      .join(' ');
  const rows = (c: SenderCheck) =>
    [
      { name: 'DMARC', what: t('senderCheck.dmarc', { domain: c.domain }), result: c.dmarc },
      { name: 'DKIM', what: t('senderCheck.dkim'), result: c.dkim },
      { name: 'SPF', what: t('senderCheck.spf', { domain: c.domain }), result: c.spf },
      ...(c.arc ? [{ name: 'ARC', what: t('senderCheck.arc'), result: c.arc }] : []),
    ] as const;

  return (
    <span class="sender-check-slot">
      <Show when={props.check}>
        {(c) => (
          <>
            <button
              ref={btn}
              type="button"
              class={`sender-check ${levelOf(c())}`}
              aria-label={`${t('senderCheck.label')} ${title(c())}`}
              onPointerEnter={() => open(150)}
              onPointerLeave={close}
              onFocus={() => open(0)}
              onBlur={close}
              onClick={(e) => {
                // (In a conversation's card, the header around it folds the message.)
                e.stopPropagation();
                if (tip()) close();
                else open(0);
              }}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Show when={levelOf(c()) === 'verified'} fallback={<Show when={levelOf(c()) === 'neutral'} fallback={<ShieldAlertIcon size={18} />}><ShieldIcon size={18} /></Show>}>
                <ShieldCheckIcon size={18} />
              </Show>
            </button>
            <Show when={tip()}>
              {(p) => (
                <Portal>
                  <div class={`sender-check-tip ${levelOf(c())}`} role="tooltip" style={{ top: `${p().top}px`, right: `${p().right}px` }}>
                    <div class="sc-title">{title(c())}</div>
                    <For each={texts(c())}>{(x) => <p class="sc-text">{x}</p>}</For>
                    <p class="sc-history">{history(c())}</p>
                    <div class="sc-head">{t('senderCheck.checks')}</div>
                    <ul class="sc-rows">
                      <For each={rows(c())}>
                        {(r) => (
                          <li class={`sc-row ${outcome(r.result)}`}>
                            <span class="sc-what">
                              {r.what} <span class="sc-name">({r.name})</span>
                            </span>
                            <span class="sc-result">{t(`senderCheck.${outcome(r.result)}`)}</span>
                          </li>
                        )}
                      </For>
                    </ul>
                    <p class="sc-by">{c().checkedBy ? t('senderCheck.checkedBy', { server: c().checkedBy! }) : t('senderCheck.checkedByServer')}</p>
                  </div>
                </Portal>
              )}
            </Show>
          </>
        )}
      </Show>
    </span>
  );
}
