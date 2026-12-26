import { createMemo, createSignal, For, type JSX, onMount, Show } from 'solid-js';
import { monthGrid, parseTime, stepTime } from '../lib/clock';
import { Portal } from 'solid-js/web';
import { placeNear, useDismiss } from './Actions';
import { clock } from '../lib/format';
import { intlLocale, t } from '../locales';

// Snooze is a reminder: the message stays where it is, and at the chosen time it comes back
// unread at the top of the Inbox (out of the archive, if it went there), with a notification
// (see `tags::SNOOZE_PREFIX` in the core).

const MENU_W = 260;

/** Unix seconds for a local date at h:00. */
const at = (d: Date, h: number) => Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate(), h).getTime() / 1000);
const plusDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/** The preset times from `now`: later today, this evening, tomorrow, the weekend, next week. */
export function snoozeChoices(now: Date): { label: string; until: number }[] {
  const out: { label: string; until: number }[] = [];
  const h = now.getHours();
  // Three hours on, on the hour, while that's still daytime.
  const later = new Date(now.getTime() + 3 * 3600_000);
  later.setMinutes(0, 0, 0);
  if (later.getDate() === now.getDate() && later.getHours() < 20) {
    out.push({ label: t('snooze.laterToday'), until: Math.floor(later.getTime() / 1000) });
  }
  if (h < 17 && at(now, 18) !== out[0]?.until) out.push({ label: t('snooze.thisEvening'), until: at(now, 18) });
  out.push({ label: t('snooze.tomorrow'), until: at(plusDays(now, 1), 8) });
  const dow = now.getDay(); // 0 Sunday … 6 Saturday
  if (dow >= 1 && dow <= 4) out.push({ label: t('snooze.thisWeekend'), until: at(plusDays(now, 6 - dow), 8) });
  out.push({ label: t('snooze.nextWeek'), until: at(plusDays(now, ((8 - dow) % 7) || 7), 8) });
  // On a Sunday next week is tomorrow: each time once.
  return out.filter((c, i) => out.findIndex((d) => d.until === c.until) === i);
}

/** The latest snooze still to go off among `ms`, or null. */
export function pendingSnooze(ms: { snoozedUntil?: number | null }[]): number | null {
  const t = Math.max(0, ...ms.map((m) => m.snoozedUntil ?? 0));
  return t > Date.now() / 1000 ? t : null;
}

/** When a snoozed message comes back: "14:00" today, "Tue 08:00" this week, else "21 Nov". */
export function fmtWake(until: number, now = new Date()): string {
  const d = new Date(until * 1000);
  const time = d.toLocaleTimeString(intlLocale, clock({ hour: 'numeric', minute: '2-digit' }));
  const days = Math.round((at(d, 0) - at(now, 0)) / 86400);
  if (days === 0) return time;
  if (days > 0 && days < 7) return `${d.toLocaleDateString(intlLocale, { weekday: 'short' })} ${time}`;
  return d.toLocaleDateString(intlLocale, { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

/** The clock shows hours 0–23 here (else 1–12 with am/pm). */
const H24 = (() => {
  try {
    const c = new Intl.DateTimeFormat(intlLocale, clock({ hour: 'numeric' })).resolvedOptions().hourCycle;
    return c === 'h23' || c === 'h24';
  } catch {
    return false;
  }
})();
/** The week starts on this day here (0 Sunday, 1 Monday). */
const FIRST_DAY = (() => {
  try {
    const info = (new Intl.Locale(navigator.language) as Intl.Locale & { weekInfo?: { firstDay: number } }).weekInfo;
    return info ? info.firstDay % 7 : 0;
  } catch {
    return 0;
  }
})();
const fmtMinutes = (m: number) =>
  new Date(2000, 0, 1, Math.floor(m / 60), m % 60).toLocaleTimeString(intlLocale, clock({ hour: 'numeric', minute: '2-digit' }));
const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** A date and time of the user's choosing: a month calendar (click a day, or arrow keys) and a
 *  time typed ("9", "2pm", "14:15") or stepped with ↑/↓ (15 minutes; Shift: an hour). The
 *  `start`: the time it has now (Unix seconds), shown to begin with. The
 *  app's own controls: WebKitGTK's date-time field kept taking the focus back to its popup. */
function CustomTime(props: { now: Date; start?: number | null; /** the button's text */ go: string; onPick: (until: number) => void }) {
  const today = new Date(props.now.getFullYear(), props.now.getMonth(), props.now.getDate());
  const start = props.start && props.start * 1000 > props.now.getTime() ? new Date(props.start * 1000) : null;
  const first = start ? new Date(start.getFullYear(), start.getMonth(), start.getDate()) : plusDays(today, 1);
  const at = start ? start.getHours() * 60 + start.getMinutes() : 8 * 60;
  const [day, setDay] = createSignal(first);
  const month = start ? first : today;
  const [shown, setShown] = createSignal(new Date(month.getFullYear(), month.getMonth(), 1));
  const [minutes, setMinutes] = createSignal(at);
  const [text, setText] = createSignal(fmtMinutes(at));
  const [bad, setBad] = createSignal(false);
  /** A time typed or stepped to, or the one it had: kept from day to day. Until then the time follows the day. */
  const [chosenTime, setChosenTime] = createSignal(!!start);
  const until = () => Math.floor(new Date(day().getFullYear(), day().getMonth(), day().getDate(), 0, minutes()).getTime() / 1000);
  const ok = () => !bad() && until() > Date.now() / 1000;
  const grid = createMemo(() => monthGrid(shown().getFullYear(), shown().getMonth(), FIRST_DAY));
  const weekdays = createMemo(() =>
    grid().slice(0, 7).map((d) => d.toLocaleDateString(intlLocale, { weekday: 'narrow' })),
  );
  /** The time a day starts with: 8 AM, or today, once that's gone, the quarter hour at least
   *  15 minutes off (2:07 PM: 2:30 PM). None left today: 8 AM, said to have passed. */
  const usualTime = (d: Date) => {
    if (!sameDay(d, today)) return 8 * 60;
    const now = new Date();
    const soonest = Math.ceil((now.getHours() * 60 + now.getMinutes() + 15) / 15) * 15;
    return soonest > 8 * 60 && soonest < 24 * 60 ? soonest : 8 * 60;
  };
  const pickDay = (d: Date) => {
    if (d < today) return;
    setDay(d);
    if (!chosenTime()) setTime(usualTime(d));
    if (d.getMonth() !== shown().getMonth() || d.getFullYear() !== shown().getFullYear()) setShown(new Date(d.getFullYear(), d.getMonth(), 1));
  };
  const moveMonth = (n: number) => setShown(new Date(shown().getFullYear(), shown().getMonth() + n, 1));
  /** The time typed, read as it's typed (the summary and Snooze follow it), tidied on leaving. */
  const readText = (v: string) => {
    setText(v);
    setChosenTime(true);
    const m = parseTime(v, H24);
    setBad(m == null && v.trim() !== '');
    if (m != null) setMinutes(m);
  };
  const takeText = () => {
    const m = parseTime(text(), H24);
    if (m == null) return setBad(text().trim() !== '');
    setBad(false);
    setMinutes(m);
    setText(fmtMinutes(m));
  };
  const setTime = (m: number) => {
    setBad(false);
    setMinutes(m);
    setText(fmtMinutes(m));
  };
  const summary = () =>
    t('snooze.dayAt', { day: day().toLocaleDateString(intlLocale, { weekday: 'short', month: 'short', day: 'numeric' }), time: fmtMinutes(minutes()) });
  let calEl: HTMLDivElement | undefined;
  return (
    <div class="snz-custom">
      <div class="snz-month">
        <button class="icon-btn snz-nav" aria-label={t('snooze.previousMonth')} disabled={shown() <= new Date(today.getFullYear(), today.getMonth(), 1)} onClick={() => moveMonth(-1)}>
          ‹
        </button>
        <span class="snz-month-name">{shown().toLocaleDateString(intlLocale, { month: 'long', year: 'numeric' })}</span>
        <button class="icon-btn snz-nav" aria-label={t('snooze.nextMonth')} onClick={() => moveMonth(1)}>
          ›
        </button>
      </div>
      <div
        class="snz-cal"
        role="grid"
        aria-label={t('snooze.day')}
        ref={calEl}
        onKeyDown={(e) => {
          const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
          if (by == null) return;
          e.preventDefault();
          e.stopPropagation();
          const d = plusDays(day(), by);
          if (d < today) return;
          pickDay(d);
          queueMicrotask(() => calEl?.querySelector<HTMLElement>('.snz-day.chosen')?.focus());
        }}
      >
        <For each={weekdays()}>{(w) => <span class="snz-wd">{w}</span>}</For>
        <For each={grid()}>
          {(d) => (
            <button
              class="snz-day"
              classList={{
                chosen: sameDay(d, day()),
                today: sameDay(d, today),
                out: d.getMonth() !== shown().getMonth(),
              }}
              disabled={d < today}
              tabIndex={sameDay(d, day()) ? 0 : -1}
              aria-label={d.toLocaleDateString(intlLocale, { weekday: 'long', month: 'long', day: 'numeric' })}
              aria-selected={sameDay(d, day())}
              onClick={() => pickDay(d)}
            >
              {d.getDate()}
            </button>
          )}
        </For>
      </div>
      <div class="snz-row">
        <input
          class="snz-time"
          classList={{ invalid: bad() }}
          type="text"
          spellcheck={false}
          aria-label={t('snooze.time')}
          title={t('snooze.timeTitle')}
          value={text()}
          onInput={(e) => readText(e.currentTarget.value)}
          onBlur={takeText}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              e.stopPropagation();
              const m = parseTime(text(), H24) ?? minutes();
              setChosenTime(true);
              setTime(stepTime(m, (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 60 : 15)));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              takeText();
              if (ok()) props.onPick(until());
            }
          }}
        />
        {/* Off but still reachable with Tab (aria-disabled): a disabled button is skipped, and
            Tab would leave the menu, which closes it. */}
        <button class="btn primary small" aria-disabled={!ok()} onClick={() => ok() && props.onPick(until())}>
          {props.go}
        </button>
      </div>
      <div class="snz-summary" aria-live="polite">
        {bad() ? t('snooze.notATime') : ok() ? summary() : t('snooze.passed')}
      </div>
    </div>
  );
}

export function SnoozeMenu(props: {
  anchor: HTMLElement;
  /** already snoozed until then: offered to cancel, and the time to start with */
  snoozedUntil: number | null;
  onPick: (until: number) => void;
  onUnsnooze: () => void;
  onClose: (refocus: boolean) => void;
}) {
  return (
    <TimeMenu
      anchor={props.anchor}
      label={t('snooze.remindMe')}
      title={t('snooze.remindMeTitle')}
      go={t('snooze.snooze')}
      start={props.snoozedUntil}
      first={(now) => (
        <Show when={props.snoozedUntil}>
          {(until) => (
            <button role="menuitem" class="vm-item" onClick={() => props.onUnsnooze()}>
              <span class="vm-label">{t('snooze.unsnooze')}</span>
              <span class="snooze-when">{t('snooze.setFor', { when: fmtWake(until(), now) })}</span>
            </button>
          )}
        </Show>
      )}
      onPick={props.onPick}
      onClose={props.onClose}
    />
  );
}

/** When a message goes out (#26): the same times as snooze's. `before`: the time it had, when
 *  it was taken back to edit. `current`: the time it has. `onNow`: Send, when the button beside the menu schedules it; `onDraft`: don't send it. */
export function SendLaterMenu(props: { anchor: HTMLElement; before?: number | null; current?: number | null; onNow?: () => void; onDraft?: () => void; onPick: (at: number) => void; onClose: (refocus: boolean) => void }) {
  return (
    <TimeMenu
      anchor={props.anchor}
      label={t('sendLater.title')}
      go={t('sendLater.schedule')}
      note={t('sendLater.note')}
      start={props.current ?? props.before}
      first={(now) => (
        <>
          <Show when={props.onNow}>
            <button role="menuitem" class="vm-item" onClick={() => props.onNow?.()}>
              <span class="vm-label">{t('sendLater.now')}</span>
            </button>
          </Show>
          <Show when={props.onDraft}>
            <button role="menuitem" class="vm-item" onClick={() => props.onDraft?.()}>
              <span class="vm-label">{t('sendLater.asDraft')}</span>
            </button>
          </Show>
          <Show when={(props.before ?? 0) > now.getTime() / 1000 && props.before}>
            {(at) => (
              <button role="menuitem" class="vm-item" onClick={() => props.onPick(at())}>
                <span class="vm-label">{t('sendLater.asBefore')}</span>
                <span class="snooze-when">{fmtWake(at(), now)}</span>
              </button>
            )}
          </Show>
        </>
      )}
      onPick={props.onPick}
      onClose={props.onClose}
    />
  );
}

/** A menu of times: `first`'s own entries, the usual ones, and a day and time of one's own. */
function TimeMenu(props: {
  anchor: HTMLElement;
  label: string;
  title?: string;
  /** the button that takes the day and time chosen */
  go: string;
  /** at the foot */
  note?: string;
  /** the day and time to start with (Unix seconds) */
  start?: number | null;
  first: (now: Date) => JSX.Element;
  onPick: (at: number) => void;
  onClose: (refocus: boolean) => void;
}) {
  let el: HTMLDivElement | undefined;
  const now = new Date();
  const choices = snoozeChoices(now);
  const [pos, setPos] = createSignal(placeNear(props.anchor, MENU_W, 260));
  const reposition = () => setPos(placeNear(props.anchor, MENU_W, el?.offsetHeight || 260));
  useDismiss(() => el, props.anchor, () => props.onClose(false), reposition);
  onMount(() =>
    queueMicrotask(() => {
      reposition();
      el?.querySelector<HTMLElement>('.vm-item')?.focus();
    }),
  );
  return (
    <Portal>
      <div
        ref={el}
        class="view-menu snooze-menu"
        role="menu"
        aria-label={props.label}
        style={{ left: `${pos().left}px`, top: `${pos().top}px`, right: 'auto', width: `${MENU_W}px` }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') {
            e.preventDefault();
            props.onClose(true);
            return;
          }
          // Tab goes round inside the menu: leaving it would close it.
          if (e.key === 'Tab') {
            const stops = [...(el?.querySelectorAll<HTMLElement>('button:not(:disabled), input, [tabindex="0"]') ?? [])].filter(
              (x) => x.tabIndex >= 0,
            );
            const i = stops.indexOf(document.activeElement as HTMLElement);
            const edge = e.shiftKey ? i <= 0 : i === stops.length - 1;
            if (edge && stops.length) {
              e.preventDefault();
              stops[e.shiftKey ? stops.length - 1 : 0]?.focus();
            }
            return;
          }
          if (e.target instanceof HTMLInputElement) return;
          const list = [...(el?.querySelectorAll<HTMLElement>('.vm-item, .snz-time') ?? [])];
          const i = list.indexOf(document.activeElement as HTMLElement);
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
          }
        }}
      >
        <div class="vm-section" title={props.title}>
          {props.label}
        </div>
        {props.first(now)}
        <For each={choices}>
          {(c) => (
            <button role="menuitem" class="vm-item" onClick={() => props.onPick(c.until)}>
              <span class="vm-label">{c.label}</span>
              <span class="snooze-when">{fmtWake(c.until, now)}</span>
            </button>
          )}
        </For>
        <div class="vm-sep" />
        <CustomTime now={now} start={props.start} go={props.go} onPick={props.onPick} />
        <Show when={props.note}>
          <p class="snz-note">{props.note}</p>
        </Show>
      </div>
    </Portal>
  );
}
