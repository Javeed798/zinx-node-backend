const MINUTE = 60_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function safeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return 'UTC';
  try {
    formatter(timeZone);
    return timeZone;
  } catch {
    return 'UTC';
  }
}

function parts(ms: number, timeZone: string) {
  const out: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** Milliseconds the zone is ahead of UTC at `ms`. */
function offset(ms: number, timeZone: string): number {
  const p = parts(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** UTC instant of a wall-clock time in a zone (DST-correct to the minute). */
export function zonedInstant(dateIso: string, hhmm: string, timeZone: string): number {
  const [y, m, d] = dateIso.split('-').map(Number) as [number, number, number];
  const [h, mi] = hhmm.split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const first = guess - offset(guess, timeZone);
  return guess - offset(first, timeZone);
}

export function localDate(ms: number, timeZone: string): string {
  const p = parts(ms, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function addDays(dateIso: string, days: number): string {
  const d = new Date(`${dateIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** ISO weekday: Monday = 1 … Sunday = 7. */
export function isoWeekday(dateIso: string): number {
  const day = new Date(`${dateIso}T00:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

/**
 * A work center's shift calendar: one window per working day starting at `shiftStart`
 * and lasting `hoursPerDay`. Allocation walks windows forward, so an operation longer
 * than a shift continues on the next working day.
 */
export class WorkCalendar {
  private readonly days: Set<number>;
  private readonly shift: string;

  constructor(
    readonly timeZone: string,
    workingDays: readonly number[],
    shiftStart: string,
    readonly hoursPerDay: number,
  ) {
    this.days = new Set(workingDays.length ? workingDays : [1, 2, 3, 4, 5]);
    this.shift = shiftStart.slice(0, 5);
  }

  window(dateIso: string): { start: number; end: number } | null {
    if (!this.days.has(isoWeekday(dateIso)) || this.hoursPerDay <= 0) return null;
    const start = zonedInstant(dateIso, this.shift, this.timeZone);
    return { start, end: start + this.hoursPerDay * 60 * MINUTE };
  }

  capacityMinutes(dateIso: string): number {
    return this.window(dateIso) ? this.hoursPerDay * 60 : 0;
  }

  /** Working minutes of [from, to) that fall on `dateIso`'s shift. */
  overlapMinutes(dateIso: string, from: number, to: number): number {
    const w = this.window(dateIso);
    if (!w) return 0;
    return Math.max(0, Math.min(to, w.end) - Math.max(from, w.start)) / MINUTE;
  }

  /** Earliest start at or after `from` and the finish after `minutes` of working time. */
  allocate(from: number, minutes: number): { start: number; end: number } {
    let day = localDate(from, this.timeZone);
    let t = from;
    let left = Math.max(0, minutes);
    let start: number | null = null;
    for (let guard = 0; guard < 3700; guard++) {
      const w = this.window(day);
      if (w && t < w.end) {
        const s = Math.max(t, w.start);
        if (start === null) start = s;
        const available = (w.end - s) / MINUTE;
        if (left <= available) return { start, end: s + left * MINUTE };
        left -= available;
        t = w.end;
      }
      day = addDays(day, 1);
    }
    const s = start ?? from;
    return { start: s, end: s + left * MINUTE };
  }
}
