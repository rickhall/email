import { createSignal, For, onCleanup, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import type { SenderCheck } from '../types';
import { ShieldAlertIcon } from './Icons';
import { t } from '../locales';

// A forged sender (#104): a red shield at the top right of the reader, from the checks the
// account's server made as the message arrived. It only warns: a pass proves the address, not
// who's behind it (a phisher's own domain passes), so a message that passed shows nothing.
// Hovering (or focusing) it explains in plain words, then each check by name. Its slot is
// always there, so nothing moves when it shows.

/** A check's result in words: passed, failed or nothing to say. */
const outcome = (r: string | null): 'pass' | 'fail' | 'none' => {
  const v = r?.toLowerCase() ?? '';
  if (v === 'pass') return 'pass';
  if (v === 'fail' || v === 'softfail' || v === 'hardfail' || v === 'permerror') return 'fail';
  return 'none';
};

export function SenderCheckMark(props: { check: SenderCheck | null | undefined }) {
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
  const rows = (c: SenderCheck) =>
    [
      { name: 'DMARC', what: t('senderCheck.dmarc', { domain: c.domain }), result: c.dmarc },
      { name: 'DKIM', what: t('senderCheck.dkim'), result: c.dkim },
      { name: 'SPF', what: t('senderCheck.spf', { domain: c.domain }), result: c.spf },
      ...(c.arc ? [{ name: 'ARC', what: t('senderCheck.arc'), result: c.arc }] : []),
    ] as const;

  return (
    <span class="sender-check-slot">
      <Show when={props.check?.state === 'failed' ? props.check : null}>
        {(c) => (
          <>
            <button
              ref={btn}
              type="button"
              class="sender-check danger"
              aria-label={`${t('senderCheck.label')} ${t('senderCheck.failed', { domain: c().domain })}`}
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
              <ShieldAlertIcon size={18} />
            </button>
            <Show when={tip()}>
              {(p) => (
                <Portal>
                  <div class="sender-check-tip danger" role="tooltip" style={{ top: `${p().top}px`, right: `${p().right}px` }}>
                    <div class="sc-title">{t('senderCheck.failed', { domain: c().domain })}</div>
                    <p class="sc-text">{t('senderCheck.failedText', { domain: c().domain })}</p>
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
