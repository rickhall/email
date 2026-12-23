import type { InviteTime } from '../types';

// When an invitation's event is, in the reader's own time zone. Plain logic: the unit tests run it.

/** What a clock in `zone` shows at `ms`, as if it were UTC; throws for a zone Intl doesn't know. */
function wallClock(ms: number, zone: string): number {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
}

/** "2026-12-24T10:00" as a clock in `zone` shows it, in ms; none: this computer's own zone. */
function momentIn(local: string, zone: string | null): number {
  if (!zone) return new Date(local).getTime();
  const wall = Date.parse(`${local}Z`);
  // The offset there, then again at the moment that gives (a clock change in between).
  let ms = wall;
  for (let i = 0; i < 2; i++) ms = wall - (wallClock(ms, zone) - ms);
  return ms;
}

/** The moment of `t` (ms), or null for a zone neither the invitation nor this computer knows. */
export function inviteMoment(t: InviteTime): number | null {
  if (t.at != null) return t.at * 1000;
  if (t.date) return new Date(`${t.date}T00:00`).getTime();
  if (!t.local) return null;
  try {
    return momentIn(t.local, t.zone);
  } catch {
    return null;
  }
}

/** Whether it's over: its end (or start) has passed, a whole day at its last midnight. */
export function invitePast(start: InviteTime | null, end: InviteTime | null, now: number): boolean {
  const last = end ?? start;
  if (!last) return false;
  const at = inviteMoment(last);
  if (at == null) return false;
  if (!last.date) return at < now;
  const next = new Date(at);
  next.setDate(next.getDate() + 1);
  return next.getTime() <= now;
}

/** "Thu, Dec 24, 2026, 10:00 – 11:00 AM", or the days of a whole-day event. */
export function inviteWhen(start: InviteTime | null, end: InviteTime | null, locale: string | undefined, clock: Intl.DateTimeFormatOptions): string {
  if (!start) return '';
  const from = inviteMoment(start);
  // A zone nobody here knows: as written, with its name.
  if (from == null) return [start.local?.replace('T', ' '), start.zone].filter(Boolean).join(' ');
  const to = end ? inviteMoment(end) : null;
  const day: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' };
  const f = new Intl.DateTimeFormat(locale, start.date ? day : { ...day, hour: 'numeric', minute: '2-digit', ...clock });
  return to != null && to > from ? f.formatRange(from, to) : f.format(from);
}
