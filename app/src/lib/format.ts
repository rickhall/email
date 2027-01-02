import { createSignal } from 'solid-js';
import { hash } from './accountMarks';
import { intlLocale, t } from '../locales';

// ------------------------------------------------------------- the clock

/** The system's clock, 24-hour or 12-hour, as the app found it at start (`src-tauri/src/
 *  clock.rs`: macOS's own setting, which the webview's Intl doesn't follow: it goes by the
 *  language and region alone); undefined: the language's own (the browser preview, Linux). */
export const HOUR_CYCLE: 'h12' | 'h23' | undefined = (() => {
  const v = (globalThis as { __MAIL_HOUR_CYCLE__?: unknown }).__MAIL_HOUR_CYCLE__;
  return v === 'h12' || v === 'h23' ? v : undefined;
})();

/** Formatting options for a time of day, on the system's clock. */
export function clock(o: Intl.DateTimeFormatOptions): Intl.DateTimeFormatOptions {
  return HOUR_CYCLE ? { ...o, hourCycle: HOUR_CYCLE } : o;
}

// ------------------------------------------------------------- smart dates

const timeFmt = new Intl.DateTimeFormat(intlLocale, clock({ hour: 'numeric', minute: '2-digit' }));
const weekdayFmt = new Intl.DateTimeFormat(intlLocale, { weekday: 'long' });
const dayTimeFmt = new Intl.DateTimeFormat(intlLocale, clock({ weekday: 'short', hour: 'numeric', minute: '2-digit' }));
const monthDayFmt = new Intl.DateTimeFormat(intlLocale, { month: 'short', day: 'numeric' });
const fullDateFmt = new Intl.DateTimeFormat(intlLocale, { month: 'short', day: 'numeric', year: 'numeric' });
const longFmt = new Intl.DateTimeFormat(
  intlLocale,
  clock({
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }),
);
const longDayFmt = new Intl.DateTimeFormat(intlLocale, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

function startOfToday(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime() / 1000;
}

/** Bumps at local midnight so rows re-render their relative dates. */
const [dayStart, setDayStart] = createSignal(startOfToday());
export { dayStart };
let cache = new Map<number, string>();
setInterval(() => {
  const s = startOfToday();
  if (s !== dayStart()) {
    cache = new Map();
    setDayStart(s);
  }
}, 60_000);

export function smartDate(ts: number): string {
  const today = dayStart(); // tracked
  const hit = cache.get(ts);
  if (hit !== undefined) return hit;
  const d = new Date(ts * 1000);
  let out: string;
  if (ts >= today) out = timeFmt.format(d);
  else if (ts >= today - 86400) out = t('list.yesterday');
  else if (ts >= today - 6 * 86400) out = weekdayFmt.format(d);
  else if (d.getFullYear() === new Date(today * 1000).getFullYear()) out = monthDayFmt.format(d);
  else out = fullDateFmt.format(d);
  if (cache.size > 20_000) cache = new Map();
  cache.set(ts, out);
  return out;
}

/** A date in the message list, whose headers name the days: yesterday and the days before it that
 *  `smartDate` names have their time as well ("Thu 2:05 PM"). The day stays: the header scrolls
 *  away, and a time alone is today's. */
export function rowDate(ts: number): string {
  const today = dayStart(); // tracked
  return ts < today && ts >= today - 6 * 86400 ? dayTimeFmt.format(new Date(ts * 1000)) : smartDate(ts);
}

/** When a message goes out, in full: "Fri, Oct 16 at 8:00 AM". */
export function fmtSendAt(at: number): string {
  const d = new Date(at * 1000);
  const year = d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric';
  return t('snooze.dayAt', {
    day: d.toLocaleDateString(intlLocale, { weekday: 'short', month: 'short', day: 'numeric', year }),
    time: d.toLocaleTimeString(intlLocale, clock({ hour: 'numeric', minute: '2-digit' })),
  });
}

/** A day, written out whichever it is (on paper "Today" says nothing). */
export function longDay(ts: number): string {
  return longDayFmt.format(new Date(ts * 1000));
}

export function longDate(ts: number): string {
  return longFmt.format(new Date(ts * 1000));
}

/** The time of day alone ("9:41 AM"), on the system's clock. */
export function timeOfDay(ts: number): string {
  return timeFmt.format(new Date(ts * 1000));
}

const dayFmt = new Intl.DateTimeFormat(intlLocale, { weekday: 'long', month: 'long', day: 'numeric' });
const dayYearFmt = new Intl.DateTimeFormat(intlLocale, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
/** A day, as a chat's divider names it: Today, Yesterday, else "Thursday, December 9" (with the
 *  year when it's another). */
export function dayLabel(ts: number): string {
  const today = dayStart();
  if (ts >= today) return t('chat.today');
  if (ts >= today - 86400) return t('list.yesterday');
  const d = new Date(ts * 1000);
  return (d.getFullYear() === new Date(today * 1000).getFullYear() ? dayFmt : dayYearFmt).format(d);
}

// ------------------------------------------------------------- numbers / sizes

const numFmt = new Intl.NumberFormat(intlLocale);
export const fmtNum = (n: number) => numFmt.format(n);

export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

// ------------------------------------------------------------- avatars


export function avatarColor(addr: string): string {
  const h = hash(addr.toLowerCase());
  const hue = h % 360;
  const sat = 52 + (h >> 9) % 18;
  return `hsl(${hue} ${sat}% 52%)`;
}

export function initials(name: string | null | undefined, addr: string): string {
  const src = (name && name.trim()) || addr.split('@')[0] || '?';
  const words = src
    .replace(/["'()[\]<>]/g, '')
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (words.length === 0) return '?';
  const first = [...(words[0] ?? '')][0] ?? '';
  const last = words.length > 1 ? ([...(words[words.length - 1] ?? '')][0] ?? '') : '';
  return (first + last).toUpperCase();
}

// ------------------------------------------------------------- linkify

export type TextPart = { t: 'text'; v: string } | { t: 'link'; v: string; href: string };

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

export function linkify(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    // Trim trailing punctuation that is almost never part of the URL.
    const trail = /[.,;:!?)\]}’]+$/.exec(url);
    if (trail) url = url.slice(0, -trail[0].length);
    const start = m.index ?? 0;
    if (start > last) parts.push({ t: 'text', v: text.slice(last, start) });
    const href = url.includes('@') && !url.includes('/') ? `mailto:${url}` : url.startsWith('www.') ? `https://${url}` : url;
    parts.push({ t: 'link', v: url, href });
    last = start + url.length;
  }
  if (last < text.length) parts.push({ t: 'text', v: text.slice(last) });
  return parts;
}

// ------------------------------------------------------------- storage

export function loadPref<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function savePref(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
  for (const cb of saved) cb(key);
}

const saved: ((key: string) => void)[] = [];
/** Whenever this window saves something here. */
export function onPrefSaved(cb: (key: string) => void): void {
  saved.push(cb);
}
