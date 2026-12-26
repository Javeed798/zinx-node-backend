/**
 * Minimal 5-field cron (minute hour day-of-month month day-of-week) with IANA time zones.
 * Supports `*`, lists, ranges, steps, month/day names and @hourly/@daily/@weekly/@monthly/@yearly.
 */

type Field = { values: Set<number>; any: boolean };
export type ParsedCron = { minute: Field; hour: Field; dom: Field; month: Field; dow: Field };

const MACROS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

function parseField(raw: string, min: number, max: number, names?: string[], nameOffset = 0): Field {
  const values = new Set<number>();
  const toNum = (s: string): number => {
    const idx = names?.indexOf(s.toUpperCase()) ?? -1;
    const n = idx >= 0 ? idx + nameOffset : Number(s);
    if (!Number.isInteger(n)) throw new Error(`Invalid cron value "${s}"`);
    return n;
  };
  for (const part of raw.split(',')) {
    const [range, stepRaw] = part.split('/');
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid cron step "${part}"`);
    let lo: number;
    let hi: number;
    if (range === '*' || range === undefined || range === '') {
      lo = min;
      hi = max;
    } else if (range.includes('-')) {
      const [a, b] = range.split('-');
      lo = toNum(a!);
      hi = toNum(b!);
    } else {
      lo = toNum(range);
      hi = stepRaw === undefined ? lo : max;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`Cron value out of range in "${part}" (${min}-${max})`);
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return { values, any: raw === '*' };
}

export function parseCron(expr: string): ParsedCron {
  const normalized = MACROS[expr.trim().toLowerCase()] ?? expr.trim();
  const parts = normalized.split(/\s+/);
  if (parts.length !== 5) throw new Error('Cron needs 5 fields: minute hour day-of-month month day-of-week');
  const dow = parseField(parts[4]!, 0, 7, DAYS);
  if (dow.values.has(7)) {
    dow.values.delete(7);
    dow.values.add(0);
  }
  return {
    minute: parseField(parts[0]!, 0, 59),
    hour: parseField(parts[1]!, 0, 23),
    dom: parseField(parts[2]!, 1, 31),
    month: parseField(parts[3]!, 1, 12, MONTHS, 1),
    dow,
  };
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function localParts(date: Date, tz: string) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    });
    formatters.set(tz, f);
  }
  const out: Record<string, string> = {};
  for (const p of f.formatToParts(date)) out[p.type] = p.value;
  return {
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    dow: DAYS.indexOf(String(out.weekday).slice(0, 3).toUpperCase()),
  };
}

function dayMatches(c: ParsedCron, day: number, dow: number): boolean {
  if (c.dom.any && c.dow.any) return true;
  if (c.dom.any) return c.dow.values.has(dow);
  if (c.dow.any) return c.dom.values.has(day);
  return c.dom.values.has(day) || c.dow.values.has(dow);
}

/** Next fire time strictly after `after`, or null if none within ~5 years. */
export function nextCronRun(expr: string | ParsedCron, timezone = 'UTC', after: Date = new Date()): Date | null {
  const cron = typeof expr === 'string' ? parseCron(expr) : expr;
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  let t = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const limit = t + 5 * 366 * 24 * 60 * 60_000;
  for (let guard = 0; t < limit && guard < 500_000; guard++) {
    const p = localParts(new Date(t), tz);
    if (!c(cron.month, p.month) || !dayMatches(cron, p.day, p.dow)) {
      t += ((23 - p.hour) * 60 + (60 - p.minute)) * 60_000;
      continue;
    }
    if (!c(cron.hour, p.hour)) {
      t += (60 - p.minute) * 60_000;
      continue;
    }
    if (!c(cron.minute, p.minute)) {
      t += 60_000;
      continue;
    }
    return new Date(t);
  }
  return null;
}

function c(field: Field, v: number): boolean {
  return field.values.has(v);
}

export function nextCronRuns(expr: string, timezone: string, count: number, after = new Date()): Date[] {
  const parsed = parseCron(expr);
  const out: Date[] = [];
  let cursor = after;
  for (let i = 0; i < count; i++) {
    const next = nextCronRun(parsed, timezone, cursor);
    if (!next) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

export type ScheduleRule = { cron: string; timezone: string };

function hm(time: unknown): [number, number] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? '09:00').trim());
  const h = m ? Math.min(Number(m[1]), 23) : 9;
  const min = m ? Math.min(Number(m[2]), 59) : 0;
  return [h, min];
}

/**
 * Turns the schedule trigger's settings into a cron rule. Interval mode (the legacy
 * "every N minutes" schedule) returns null and keeps using `schedule_interval_minutes`.
 */
export function scheduleRuleFromNode(data: Record<string, unknown> | undefined): ScheduleRule | null {
  if (!data) return null;
  const mode = String(data.mode ?? 'interval');
  const timezone = typeof data.timezone === 'string' && isValidTimezone(data.timezone) ? data.timezone : 'UTC';
  const [h, m] = hm(data.time);
  let cron: string | null = null;
  if (mode === 'hourly') {
    const minute = Math.min(Math.max(Number(data.minute ?? 0) || 0, 0), 59);
    cron = `${minute} * * * ${data.weekdaysOnly === true ? '1-5' : '*'}`;
  } else if (mode === 'daily') {
    cron = `${m} ${h} * * ${data.weekdaysOnly === true ? '1-5' : '*'}`;
  } else if (mode === 'weekly') {
    const days = (Array.isArray(data.days) ? data.days : [1])
      .map(Number)
      .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
    cron = `${m} ${h} * * ${days.length ? [...new Set(days)].sort().join(',') : '1'}`;
  } else if (mode === 'monthly') {
    const dom = Math.min(Math.max(Number(data.dayOfMonth ?? 1) || 1, 1), 31);
    cron = `${m} ${h} ${dom} * *`;
  } else if (mode === 'cron' && typeof data.cron === 'string' && data.cron.trim()) {
    cron = data.cron.trim();
  }
  if (!cron) return null;
  parseCron(cron);
  return { cron, timezone };
}

export function scheduleRuleFromGraph(graph: unknown): ScheduleRule | null {
  const nodes = (graph as { nodes?: { type?: string; data?: Record<string, unknown> }[] } | null)?.nodes ?? [];
  const trigger = nodes.find((n) => {
    const t = typeof n.data?.nodeType === 'string' && n.data.nodeType ? n.data.nodeType : n.type;
    return t === 'trigger.schedule';
  });
  if (trigger && trigger.data?.disabled !== true) {
    try {
      return scheduleRuleFromNode(trigger.data);
    } catch {
      return null;
    }
  }
  const poll = nodes.find((n) => {
    const t = typeof n.data?.nodeType === 'string' && n.data.nodeType ? n.data.nodeType : n.type;
    return t === 'trigger.poll';
  });
  if (!poll || poll.data?.disabled === true) return null;
  const minutes = Math.min(Math.max(Number(poll.data?.intervalMinutes ?? 15) || 15, 1), 59);
  return { cron: `*/${minutes} * * * *`, timezone: typeof poll.data?.timezone === 'string' ? poll.data.timezone : 'UTC' };
}
