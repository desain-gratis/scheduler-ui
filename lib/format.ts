import { ExecutionStatus } from '@/types/scheduler';

export const STATUS_STYLES: Record<ExecutionStatus, { badge: string; dot: string }> = {
  PENDING: { badge: 'bg-amber-100 text-amber-800 ring-amber-200', dot: 'bg-amber-400' },
  IN_PROGRESS: { badge: 'bg-sky-100 text-sky-800 ring-sky-200', dot: 'bg-sky-500' },
  RETRYING: { badge: 'bg-yellow-100 text-yellow-800 ring-yellow-300', dot: 'bg-yellow-500' },
  SUCCEED: { badge: 'bg-emerald-100 text-emerald-800 ring-emerald-200', dot: 'bg-emerald-500' },
  FAILED: { badge: 'bg-red-100 text-red-800 ring-red-200', dot: 'bg-red-500' },
  TIMEOUT: { badge: 'bg-orange-100 text-orange-800 ring-orange-200', dot: 'bg-orange-500' },
  INTERRUPTED: { badge: 'bg-purple-100 text-purple-800 ring-purple-200', dot: 'bg-purple-500' },
  MISSED: { badge: 'bg-rose-100 text-rose-800 ring-rose-200', dot: 'bg-rose-400' },
  CANCELLED: { badge: 'bg-slate-200 text-slate-700 ring-slate-300', dot: 'bg-slate-400' },
};

/**
 * Date and time in the viewer's default locale. `weekday: true` adds the short day of week
 * (e.g. "Sun"), so weekends and weekdays are easy to tell apart.
 */
export function fmtDateTime(
  iso?: string | null,
  timeZone?: string,
  opts: { weekday?: boolean } = {},
): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    ...(opts.weekday ? { weekday: 'short' as const } : {}),
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZone,
  });
}

/** Time of day with milliseconds in the given timezone, e.g. "03:00:24.604" (for log lines). */
export function fmtLogTime(iso?: string | null, timeZone?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
    hour12: false,
    timeZone,
  });
}

/** Calendar day (YYYY-MM-DD) of an instant in the given timezone, independent of the UI locale. */
export function dayInTimezone(d: Date, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Offset of `timeZone` from UTC, in minutes, at the given instant (e.g. +420 for Asia/Jakarta). */
function tzOffsetMinutes(ms: number, timeZone: string): number {
  const sec = Math.floor(ms / 1000) * 1000;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(sec));
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour') % 24, n('minute'), n('second'));
  return Math.round((asUtc - sec) / 60000);
}

/** Wall-clock parts of an instant in a timezone: { date: "YYYY-MM-DD", time: "HH:MM:SS" }. */
export function wallClock(d: Date, timeZone: string): { date: string; time: string } {
  const off = tzOffsetMinutes(d.getTime(), timeZone);
  const iso = new Date(Math.floor(d.getTime() / 1000) * 1000 + off * 60000).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 19) };
}

/** Turns a wall-clock date + time ("YYYY-MM-DD", "HH:MM:SS") in `timeZone` into the instant. */
export function fromWallClock(date: string, time: string, timeZone: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(time.trim());
  if (!m || !t) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +t[1], +t[2], +(t[3] ?? 0));
  const off1 = tzOffsetMinutes(guess, timeZone);
  let ms = guess - off1 * 60000;
  const off2 = tzOffsetMinutes(ms, timeZone);
  if (off2 !== off1) ms = guess - off2 * 60000;
  const d = new Date(ms);
  // Reject dates the calendar does not have (e.g. 2026-02-31).
  return wallClock(d, timeZone).date === date ? d : null;
}

/** RFC3339 with the timezone's UTC offset, second resolution: 2026-12-06T19:00:00+07:00. */
export function toRFC3339(d: Date, timeZone: string): string {
  const { date, time } = wallClock(d, timeZone);
  const off = tzOffsetMinutes(d.getTime(), timeZone);
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${date}T${time}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** YYYY-MM-DD from local date parts (no UTC shifting). */
export function ymd(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** RFC3339 timestamp of "now" using the browser's local UTC offset (e.g. 2026-10-08T15:04:05+07:00). */
export function nowRFC3339WithOffset(): string {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function prettyJson(v: unknown): string {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}
