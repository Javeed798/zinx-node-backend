import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { findSlots, suggestSlots, type InterviewerCalendar } from '../../src/recruit/scheduling/slots.js';
import { addDaysYmd, localParts, overlaps, tzOffsetMinutes, zonedToUtc } from '../../src/recruit/scheduling/time.js';

const cal = (patch: Partial<InterviewerCalendar> = {}): InterviewerCalendar => ({
  userId: 'u1',
  name: 'Ada',
  timezone: 'UTC',
  weekly: [{ day: 1, start: '09:00', end: '12:00' }],
  bufferMinutes: 0,
  maxPerDay: 5,
  busy: [],
  interviewStarts: [],
  hasCustomAvailability: true,
  ...patch,
});

describe('time helpers', () => {
  it('converts wall-clock time to UTC across offsets and DST', () => {
    expect(zonedToUtc('2026-01-15', 9 * 60, 'Asia/Kolkata').toISOString()).toBe('2026-01-15T03:30:00.000Z');
    expect(zonedToUtc('2026-01-15', 9 * 60, 'America/New_York').toISOString()).toBe('2026-01-15T14:00:00.000Z');
    expect(zonedToUtc('2026-07-15', 9 * 60, 'America/New_York').toISOString()).toBe('2026-07-15T13:00:00.000Z');
    expect(tzOffsetMinutes(new Date('2026-01-15T00:00:00Z'), 'Asia/Kolkata')).toBe(330);
  });

  it('round-trips local parts', () => {
    const p = localParts(zonedToUtc('2026-03-02', 14 * 60 + 30, 'Europe/Berlin'), 'Europe/Berlin');
    expect(p.ymd).toBe('2026-03-02');
    expect(p.minutes).toBe(14 * 60 + 30);
  });

  it('adds days across month and year boundaries', () => {
    expect(addDaysYmd('2026-01-31', 1)).toBe('2026-02-01');
    expect(addDaysYmd('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('treats touching intervals as non-overlapping', () => {
    expect(overlaps(0, 10, 10, 20)).toBe(false);
    expect(overlaps(0, 11, 10, 20)).toBe(true);
  });
});

describe('slot finder', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  // 2026-01-05 is a Monday.
  const monday = '2026-01-05';

  it('only offers slots inside the weekly window', () => {
    const slots = findSlots({ calendars: [cal()], durationMinutes: 60, from: monday, to: monday, timezone: 'UTC', mode: 'all' });
    expect(slots.map((s) => s.start.slice(11, 16))).toEqual(['09:00', '09:30', '10:00', '10:30', '11:00']);
  });

  it('respects busy blocks and the interview buffer', () => {
    const busyStart = Date.parse(`${monday}T10:00:00Z`);
    const slots = findSlots({
      calendars: [cal({ bufferMinutes: 30, busy: [{ start: busyStart, end: busyStart + 3_600_000, kind: 'interview' }] })],
      durationMinutes: 30,
      from: monday,
      to: monday,
      timezone: 'UTC',
      mode: 'all',
    });
    const starts = slots.map((s) => s.start.slice(11, 16));
    expect(starts).toContain('09:00');
    expect(starts).not.toContain('09:30');
    expect(starts).not.toContain('10:30');
    expect(starts).toContain('11:30');
  });

  it('panel mode needs everyone, pool mode needs anyone', () => {
    const early = cal({ userId: 'a', weekly: [{ day: 1, start: '09:00', end: '10:00' }] });
    const late = cal({ userId: 'b', weekly: [{ day: 1, start: '11:00', end: '12:00' }] });
    const input = { calendars: [early, late], durationMinutes: 60, from: monday, to: monday, timezone: 'UTC' };
    expect(findSlots({ ...input, mode: 'all' })).toEqual([]);
    const pool = findSlots({ ...input, mode: 'any' });
    expect(pool.map((s) => s.availableUserIds)).toEqual([['a'], ['b']]);
  });

  it('enforces the per-day interview cap', () => {
    const slots = findSlots({
      calendars: [cal({ maxPerDay: 1, interviewStarts: [Date.parse(`${monday}T08:00:00Z`)] })],
      durationMinutes: 30,
      from: monday,
      to: monday,
      timezone: 'UTC',
      mode: 'all',
    });
    expect(slots).toEqual([]);
  });

  it('honours minimum notice', () => {
    vi.setSystemTime(new Date(`${monday}T08:30:00Z`));
    const slots = findSlots({ calendars: [cal()], durationMinutes: 30, from: monday, to: monday, timezone: 'UTC', mode: 'all', minNoticeMinutes: 120 });
    expect(slots[0]?.start).toBe(`${monday}T10:30:00.000Z`);
  });

  it('suggests a spread of slots, at most N per day and 2h apart', () => {
    const slots = findSlots({
      calendars: [cal({ weekly: [1, 2, 3].map((day) => ({ day, start: '09:00', end: '17:00' })) })],
      durationMinutes: 30,
      from: monday,
      to: addDaysYmd(monday, 2),
      timezone: 'UTC',
      mode: 'all',
    });
    const picked = suggestSlots(slots, 'UTC', 6, 2);
    expect(picked).toHaveLength(6);
    const byDay = new Map<string, number[]>();
    for (const s of picked) byDay.set(s.start.slice(0, 10), [...(byDay.get(s.start.slice(0, 10)) ?? []), Date.parse(s.start)]);
    for (const times of byDay.values()) {
      expect(times.length).toBeLessThanOrEqual(2);
      if (times.length === 2) expect(Math.abs(times[1]! - times[0]!)).toBeGreaterThanOrEqual(2 * 3_600_000);
    }
    expect([...picked].sort((a, b) => a.start.localeCompare(b.start))).toEqual(picked);
  });
});
