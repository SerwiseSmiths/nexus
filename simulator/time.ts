import FakeTimers from '@sinonjs/fake-timers';

// ---------------------------------------------------------------------------
// Simulated time. Only `Date` is faked — timers, promises and I/O run for
// real, so Prisma and the services work normally while `new Date()` /
// `Date.now()` everywhere in nexus return the simulated "now".
// All times in scenario files are IST (UTC+5:30, no DST).
// ---------------------------------------------------------------------------

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

let clock: ReturnType<typeof FakeTimers.install> | null = null;

export function installClock(start: Date): void {
  uninstallClock();
  clock = FakeTimers.install({ now: start, toFake: ['Date'] });
}

export function setNow(t: Date): void {
  if (!clock) throw new Error('simulated clock not installed');
  clock.setSystemTime(t);
}

export function uninstallClock(): void {
  clock?.uninstall();
  clock = null;
}

export function now(): Date {
  return new Date();
}

// "2026-12-15 10:00", "2026-12-15T10:00", "2026-12-15 10:00:30" — IST.
export function parseIst(text: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text.trim());
  if (!m) throw new Error(`Bad time "${text}" — use "YYYY-MM-DD HH:MM" (IST)`);
  const [, y, mo, d, h, mi, s] = m;
  const utc = Date.UTC(+y, +mo - 1, +d, +h, +mi, s ? +s : 0) - IST_OFFSET_MS;
  return new Date(utc);
}

// "5m", "2h", "1d", "1h30m", "90s" → milliseconds.
export function parseDuration(text: string): number {
  const t = text.trim();
  const re = /(\d+(?:\.\d+)?)\s*(d|h|m|s)/g;
  let total = 0;
  let consumed = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(t)) !== null) {
    const n = parseFloat(m[1]);
    total += m[2] === 'd' ? n * DAY : m[2] === 'h' ? n * HOUR : m[2] === 'm' ? n * MINUTE : n * 1000;
    consumed += m[0];
  }
  if (!total || consumed.replace(/\s/g, '') !== t.replace(/\s/g, '')) {
    throw new Error(`Bad duration "${text}" — use e.g. 5m, 2h, 1d, 1h30m`);
  }
  return total;
}

// Absolute IST time, or "+2h" / "-10h" relative to `base`.
export function parseTimeOrOffset(text: string, base: Date): Date {
  const t = text.trim();
  if (t.startsWith('+')) return new Date(base.getTime() + parseDuration(t.slice(1)));
  if (t.startsWith('-')) return new Date(base.getTime() - parseDuration(t.slice(1)));
  return parseIst(t);
}

function istParts(d: Date) {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`,
    time: `${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}`,
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][ist.getUTCDay()],
  };
}

export function formatIst(d: Date): string {
  const p = istParts(d);
  return `${p.weekday} ${p.date} ${p.time}`;
}

export function formatIstTime(d: Date): string {
  return istParts(d).time;
}

export function istDate(d: Date): string {
  return istParts(d).date;
}

// The next whole minute strictly after `t` (the cron-job.org grid).
export function nextMinuteAfter(t: Date): Date {
  return new Date((Math.floor(t.getTime() / MINUTE) + 1) * MINUTE);
}

// Next time after `from` that the IST wall clock reads `hour`:00.
export function nextIstHour(from: Date, hour: number): Date {
  const istMidnight = Date.parse(`${istDate(from)}T00:00:00Z`) - IST_OFFSET_MS;
  let t = istMidnight + hour * HOUR;
  while (t <= from.getTime()) t += DAY;
  return new Date(t);
}

export function formatDuration(ms: number): string {
  const mins = Math.round(ms / MINUTE);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h < 24) return m ? `${h}h${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${d}d${rh}h` : `${d}d`;
}
