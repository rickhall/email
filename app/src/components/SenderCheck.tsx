import { createSignal, For, onCleanup, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import type { SenderCheck } from '../types';
import { ShieldAlertIcon } from './Icons';
import { t } from '../locales';

// A warning about who a message is from (#104), at the top right of the reader: red for a forged
// sender, from the checks the account's server made as it arrived; amber for spam (in a Spam
// folder, or marked by a spam filter), wherever it's seen (search, All Mail, a conversation).
// It only warns: a pass proves the address, not who's behind it (a phisher's own domain
// passes), so a message that passed shows nothing.
// Hovering (or focusing) it explains in plain words, then each check by name. Its slot is
// always there, so nothing moves when it shows.

/** A check's result in words: passed, failed or nothing to say. */
const outcome = (r: string | null): 'pass' | 'fail' | 'none' => {
  const v = r?.toLowerCase() ?? '';
  if (v === 'pass') return 'pass';
  if (v === 'fail' || v === 'softfail' || v === 'hardfail' || v === 'permerror') return 'fail';
  return 'none';
};

export function SenderCheckMark(props: { check: SenderCheck | null | undefined; spam: 'folder' | 'filter' | null | undefined }) {
  /** What it warns of: red wins over amber. */
  const shown = () => {
    const c = props.check?.state === 'failed' ? props.check : null;
    return c || props.spam ? { c, spam: props.spam ?? null } : null;
  };
  const spamTitle = (s: 'folder' | 'filter') => (s === 'folder' ? t('senderCheck.spam') : t('senderCheck.spamFilter'));
  const spamText = (s: 'folder' | 'filter') => (s === 'folder' ? t('senderCheck.spamText') : t('senderCheck.spamFilterText'));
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
      <Show when={shown()}>
        {(w) => (
          <>
            <button
              ref={btn}
              type="button"
              class={`sender-check ${w().c ? 'danger' : 'caution'}`}
              aria-label={`${t('senderCheck.label')} ${w().c ? t('senderCheck.failed', { domain: w().c!.domain }) : spamTitle(w().spam!)}`}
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
              onKeyDown={(e) => {
                // (Enter and Space press it; in a conversation's card they'd also fold the
                // message. Every other key is the app's: j/k, e, #…)
                if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
              }}
            >
              <ShieldAlertIcon size={18} />
            </button>
            <Show when={tip()}>
              {(p) => (
                <Portal>
                  <div class={`sender-check-tip ${w().c ? 'danger' : 'caution'}`} role="tooltip" style={{ top: `${p().top}px`, right: `${p().right}px` }}>
                    <Show
                      when={w().c}
                      fallback={
                        <>
                          <div class="sc-title">{spamTitle(w().spam!)}</div>
                          <p class="sc-text">{spamText(w().spam!)}</p>
                        </>
                      }
                    >
                      {(c) => (
                        <>
                          <div class="sc-title">{t('senderCheck.failed', { domain: c().domain })}</div>
                          <p class="sc-text">{t('senderCheck.failedText', { domain: c().domain })}</p>
                          <Show when={w().spam}>{(s) => <p class="sc-text">{spamText(s())}</p>}</Show>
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
                        </>
                      )}
                    </Show>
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
