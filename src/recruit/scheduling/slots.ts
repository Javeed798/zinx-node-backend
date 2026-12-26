import { addDaysYmd, hhmmToMinutes, localParts, overlaps, safeTimezone, zonedToUtc } from './time.js';

export type WeeklyWindow = { day: number; start: string; end: string };

export type InterviewerCalendar = {
  userId: string;
  name: string;
  timezone: string;
  weekly: WeeklyWindow[];
  bufferMinutes: number;
  maxPerDay: number;
  /** Busy intervals (ms since epoch), already including any interview-specific buffers. */
  /** `source` is the busy block's origin: `manual` or a connected calendar provider. */
  busy: { start: number; end: number; kind: 'interview' | 'block' | 'leave'; source?: string }[];
  /** Interview starts (ms) used for the per-day cap. */
  interviewStarts: number[];
  hasCustomAvailability: boolean;
};

export type Slot = { start: string; end: string; availableUserIds: string[]; score: number };

export const DEFAULT_WEEKLY: WeeklyWindow[] = [1, 2, 3, 4, 5].map((day) => ({ day, start: '09:00', end: '17:00' }));

function freeAt(cal: InterviewerCalendar, start: number, end: number): boolean {
  const tz = safeTimezone(cal.timezone);
  const s = localParts(new Date(start), tz);
  const e = localParts(new Date(end - 1), tz);
  if (s.ymd !== e.ymd) return false;
  const windows = (cal.weekly.length > 0 ? cal.weekly : DEFAULT_WEEKLY).filter((w) => w.day === s.weekday);
  const inWindow = windows.some((w) => s.minutes >= hhmmToMinutes(w.start) && e.minutes + 1 <= hhmmToMinutes(w.end));
  if (!inWindow) return false;
  const buffer = cal.bufferMinutes * 60_000;
  for (const block of cal.busy) {
    const pad = block.kind === 'interview' ? buffer : 0;
    if (overlaps(start, end, block.start - pad, block.end + pad)) return false;
  }
  const sameDay = cal.interviewStarts.filter((t) => localParts(new Date(t), tz).ymd === s.ymd).length;
  return sameDay < cal.maxPerDay;
}

/**
 * Candidate start times on a fixed grid across the date range (in the requester's timezone).
 * `mode = all` needs every interviewer free (panel); `any` returns slots where at least one is free (pool).
 */
export function findSlots(input: {
  calendars: InterviewerCalendar[];
  durationMinutes: number;
  from: string;
  to: string;
  timezone: string;
  mode: 'all' | 'any';
  stepMinutes?: number;
  minNoticeMinutes?: number;
  limit?: number;
}): Slot[] {
  const tz = safeTimezone(input.timezone);
  const step = input.stepMinutes ?? 30;
  const duration = input.durationMinutes * 60_000;
  const earliest = Date.now() + (input.minNoticeMinutes ?? 120) * 60_000;
  const slots: Slot[] = [];
  const maxDays = 62;
  let day = input.from;
  for (let i = 0; i <= maxDays && day <= input.to; i += 1, day = addDaysYmd(input.from, i)) {
    for (let minute = 0; minute + input.durationMinutes <= 24 * 60; minute += step) {
      const start = zonedToUtc(day, minute, tz).getTime();
      if (start < earliest) continue;
      const end = start + duration;
      const available = input.calendars.filter((cal) => freeAt(cal, start, end)).map((cal) => cal.userId);
      const ok = input.mode === 'all' ? available.length === input.calendars.length : available.length > 0;
      if (!ok) continue;
      const local = localParts(new Date(start), tz);
      // Prefer late-morning / early-afternoon and fuller panels.
      const timeScore = 1 - Math.min(1, Math.abs(local.minutes - 13 * 60) / (6 * 60));
      const panelScore = available.length / Math.max(1, input.calendars.length);
      slots.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString(), availableUserIds: available, score: Math.round((timeScore * 0.4 + panelScore * 0.6) * 100) });
    }
  }
  return slots.slice(0, input.limit ?? 400);
}

/** Best few slots spread across days (at most `perDay` per day), for one-click suggestions. */
export function suggestSlots(slots: Slot[], timezone: string, count = 8, perDay = 2): Slot[] {
  const tz = safeTimezone(timezone);
  const byDay = new Map<string, Slot[]>();
  for (const slot of slots) {
    const ymd = localParts(new Date(slot.start), tz).ymd;
    const list = byDay.get(ymd) ?? [];
    list.push(slot);
    byDay.set(ymd, list);
  }
  const picked: Slot[] = [];
  for (const list of byDay.values()) {
    const best = [...list].sort((a, b) => b.score - a.score);
    const chosen: Slot[] = [];
    for (const slot of best) {
      if (chosen.length >= perDay) break;
      if (chosen.every((c) => Math.abs(new Date(c.start).getTime() - new Date(slot.start).getTime()) >= 2 * 3_600_000)) chosen.push(slot);
    }
    picked.push(...chosen);
    if (picked.length >= count) break;
  }
  return picked.slice(0, count).sort((a, b) => a.start.localeCompare(b.start));
}
