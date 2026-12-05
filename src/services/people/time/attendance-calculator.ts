import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { AttendanceSettings } from '../../../repositories/people/time/attendance-settings.repository.js';
import {
  AttendanceRepository,
  type EffectiveShift,
  type RecordCore,
} from '../../../repositories/people/time/attendance.repository.js';
import type { TimeEmployee } from '../../../repositories/people/time/time-employee.repository.js';
import { addDays, hhmmToMinutes, minutesBetween, weekday, zonedToUtc } from './time-clock.js';

export type ExpectedDay = {
  shift: EffectiveShift | null;
  startAt: Date;
  endAt: Date;
  isWorkingDay: boolean;
};

export type RecomputeResult = {
  record: RecordCore;
  /** True the first time this day's overtime crossed the employee's threshold. */
  overtimeAlertCreated: boolean;
};

/**
 * Turns raw sessions/breaks into the day's numbers. Every number on an attendance
 * record is derived here, so clock-out, auto-close and approved corrections can never
 * disagree about how late, early or overtime is worked out.
 */
export class AttendanceCalculator {
  private readonly repo = new AttendanceRepository();

  /**
   * The shift (or workspace default window) a person is expected to work on `workDate`.
   * Replaces the source's hard-coded 10:10 / 18:45 with the settings defaults.
   */
  async expected(
    tx: SqlExecutor,
    employeeId: string,
    workDate: string,
    settings: AttendanceSettings,
  ): Promise<ExpectedDay> {
    const shift = await this.repo.effectiveShift(tx, employeeId, workDate);
    const start = shift?.startTime ?? settings.defaultShiftStart;
    const end = shift?.endTime ?? settings.defaultShiftEnd;
    const startAt = zonedToUtc(workDate, start, settings.timezone);
    // An end at or before the start means the shift finishes the next morning.
    const endDate = hhmmToMinutes(end) <= hhmmToMinutes(start) ? addDays(workDate, 1) : workDate;
    const endAt = zonedToUtc(endDate, end, settings.timezone);
    const days = shift !== null && shift.daysOfWeek.length > 0 ? shift.daysOfWeek : settings.workingDays;
    return { shift, startAt, endAt, isWorkingDay: days.includes(weekday(workDate)) };
  }

  /** Same rule as the source: minutes past the start, minus the grace period, never below zero. */
  lateMinutes(checkIn: Date, expected: ExpectedDay, graceMinutes: number): number {
    if (!expected.isWorkingDay) return 0;
    const late = minutesBetween(expected.startAt, checkIn);
    return late > graceMinutes ? Math.max(0, late - graceMinutes) : 0;
  }

  async recompute(
    tx: SqlExecutor,
    record: RecordCore,
    employee: TimeEmployee,
    settings: AttendanceSettings,
  ): Promise<RecomputeResult> {
    const totals = await this.repo.totals(tx, record.id);
    const expected = await this.expected(tx, employee.id, record.workDate, settings);

    const worked = Math.max(0, totals.grossSeconds - totals.breakSeconds);
    const thresholdSeconds = employee.overtimeThresholdMinutes * 60;
    const overtime = Math.max(0, worked - thresholdSeconds);

    const late = totals.firstStart ? this.lateMinutes(totals.firstStart, expected, settings.gracePeriodMinutes) : 0;
    const dayClosed = totals.openSessions === 0 && totals.lastEnd !== null;
    const early =
      dayClosed && expected.isWorkingDay && totals.lastEnd !== null && totals.lastEnd < expected.endAt
        ? minutesBetween(totals.lastEnd, expected.endAt)
        : 0;
    const leftWayEarly = early > settings.earlyDepartureFlagMinutes;
    // Same idea as the source: with a shift assigned, leaving long before the end is a missed punch.
    const missed = (expected.shift !== null && dayClosed && leftWayEarly ? 1 : 0) + totals.autoClosed;

    await this.repo.setLateArrival(tx, record.id, late);
    await this.repo.saveMetrics(tx, record.id, {
      totalWorkedSeconds: worked,
      breakSeconds: totals.breakSeconds,
      overtimeSeconds: overtime,
      earlyDepartureMinutes: early,
      missedPunches: missed,
    });

    let overtimeAlertCreated = false;
    if (overtime > 0) {
      const alert = await this.repo.upsertOvertimeAlert(tx, {
        workspaceId: record.workspaceId,
        employeeId: employee.id,
        workDate: record.workDate,
        overtimeMinutes: Math.floor(overtime / 60),
        thresholdMinutes: employee.overtimeThresholdMinutes,
      });
      overtimeAlertCreated = alert.created;
    } else {
      await this.repo.clearOvertimeAlert(tx, employee.id, record.workDate);
    }

    const fresh = await this.repo.findRecord(tx, record.workspaceId, record.id);
    return { record: fresh ?? record, overtimeAlertCreated };
  }
}
