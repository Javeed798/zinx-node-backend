import type { AnalyticsQuery, ExportQuery, ReportQuery } from '../../../dtos/people/time/attendance.schema.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import {
  AttendanceQueryRepository,
  type EmployeeAggregate,
} from '../../../repositories/people/time/attendance-query.repository.js';
import {
  AttendanceSettingsRepository,
  type AttendanceSettings,
} from '../../../repositories/people/time/attendance-settings.repository.js';
import type { Actor } from '../../../types/actor.js';
import {
  addDays,
  addMonths,
  daysBetween,
  eachDate,
  endOfMonth,
  localDate,
  localParts,
  startOfMonth,
  weekStartOf,
  weekday,
} from './time-clock.js';
import { ATTENDANCE_SLUG, type TimeAccess } from './time-access.js';

const round = (value: number, digits = 2) => Number(value.toFixed(digits));
const pct = (part: number, whole: number) => (whole > 0 ? round((part / whole) * 100) : 0);
const hours = (seconds: number) => round(seconds / 3600);

function periodRange(period: 'week' | 'month' | 'year', today: string): { from: string; to: string } {
  if (period === 'week') {
    const from = weekStartOf(today);
    return { from, to: addDays(from, 6) };
  }
  if (period === 'year') return { from: `${today.slice(0, 4)}-01-01`, to: `${today.slice(0, 4)}-12-31` };
  return { from: startOfMonth(today), to: endOfMonth(today) };
}

function csvCell(value: string | number): string {
  let text = String(value);
  // Neutralise spreadsheet formulas in user-controlled text such as names.
  if (/^[=+\-@]/.test(text) && Number.isNaN(Number(text))) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function formatClock(instant: Date | null, timeZone: string): string {
  if (instant === null) return '';
  const { minutes } = localParts(instant, timeZone);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Analytics, bucketed reports and CSV export (merged from the source's four analytics routes). */
export class AttendanceAnalyticsService {
  private readonly queries = new AttendanceQueryRepository();
  private readonly settings = new AttendanceSettingsRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: TimeAccess,
  ) {}

  /** Working days between two dates that fall on the workspace's working weekdays, minus holidays. */
  private expectedDays(
    from: string,
    to: string,
    joinDate: string,
    settings: AttendanceSettings,
    holidays: ReadonlySet<string>,
    today: string,
  ): number {
    const start = joinDate > from ? joinDate : from;
    const end = to > today ? today : to;
    if (end < start) return 0;
    return eachDate(start, end).filter((date) => settings.workingDays.includes(weekday(date)) && !holidays.has(date)).length;
  }

  async analytics(actor: Actor, workspaceId: string, query: AnalyticsQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const visible = await this.access.visibleIds(tx, scope);
      const narrowed = this.access.narrow(visible, query.employeeId);
      const ids = narrowed.employeeId ? [narrowed.employeeId] : narrowed.ids;
      const departmentId = query.departmentId ?? null;

      const settings = await this.settings.get(tx, workspaceId);
      const today = localDate(new Date(), settings.timezone);
      const period = query.period ?? 'month';
      const { from, to } = periodRange(period, today);

      const trendFrom = addMonths(startOfMonth(today), -5);
      const trendTo = endOfMonth(today);
      const holidayRows = await this.access.employees.holidays(
        tx,
        workspaceId,
        trendFrom < from ? trendFrom : from,
        trendTo > to ? trendTo : to,
      );
      const holidays = new Set(holidayRows.map((row) => row.date));

      const [aggregates, statusDistribution, days, months] = await Promise.all([
        this.queries.employeeAggregates(tx, workspaceId, ids, departmentId, from, to),
        this.queries.statusDistribution(tx, workspaceId, ids, departmentId, from, to),
        this.queries.dayAggregates(tx, workspaceId, ids, departmentId, addDays(today, -6), today),
        this.queries.monthAggregates(tx, workspaceId, ids, departmentId, trendFrom, trendTo),
      ]);
      const activeEmployees = aggregates.filter((row) => row.status === 'active' || row.status === 'on_leave');

      const perEmployee = aggregates.map((row) => this.employeeStats(row, from, to, settings, holidays, today));
      const totalPresent = perEmployee.reduce((sum, row) => sum + row.presentDays, 0);
      const totalWorked = aggregates.reduce((sum, row) => sum + row.workedSeconds, 0);
      const totalBreak = aggregates.reduce((sum, row) => sum + row.breakSeconds, 0);
      const totalOvertime = aggregates.reduce((sum, row) => sum + row.overtimeSeconds, 0);
      const totalPunctual = aggregates.reduce((sum, row) => sum + row.punctualDays, 0);
      const rated = perEmployee.filter((row) => row.expectedDays > 0);

      const byDepartment = new Map<
        string,
        { department: string; overtimeSeconds: number; expected: number; present: number; worked: number; breaks: number }
      >();
      for (const row of perEmployee) {
        const key = row.departmentName ?? 'Unassigned';
        const entry = byDepartment.get(key) ?? {
          department: key,
          overtimeSeconds: 0,
          expected: 0,
          present: 0,
          worked: 0,
          breaks: 0,
        };
        entry.overtimeSeconds += row.overtimeSeconds;
        entry.expected += row.expectedDays;
        entry.present += Math.min(row.presentDays, row.expectedDays);
        entry.worked += row.workedSeconds;
        entry.breaks += row.breakSeconds;
        byDepartment.set(key, entry);
      }

      const scored = perEmployee
        .filter((row) => row.presentDays > 0)
        .map((row) => ({
          employeeId: row.employeeId,
          name: row.name,
          totalHours: hours(row.workedSeconds),
          productivityRate: pct(row.workedSeconds, row.workedSeconds + row.breakSeconds),
          punctualityRate: pct(row.punctualDays, row.presentDays),
        }))
        .sort((a, b) => b.productivityRate + b.punctualityRate - (a.productivityRate + a.punctualityRate));

      const dayMap = new Map(days.map((row) => [row.workDate, row]));
      const checkinTrend = eachDate(addDays(today, -6), today).map((date) => {
        const expected =
          settings.workingDays.includes(weekday(date)) && !holidays.has(date)
            ? activeEmployees.filter((row) => row.joinDate <= date).length
            : 0;
        const present = dayMap.get(date)?.present ?? 0;
        return { date, present, absent: date === today ? 0 : Math.max(0, expected - present), expected };
      });

      const monthMap = new Map(months.map((row) => [row.month, row]));
      const trends = [5, 4, 3, 2, 1, 0].map((back) => {
        const start = addMonths(startOfMonth(today), -back);
        const end = endOfMonth(start);
        const found = monthMap.get(start);
        const expected = aggregates.reduce(
          (sum, row) => sum + this.expectedDays(start, end, row.joinDate, settings, holidays, today),
          0,
        );
        const present = found?.present ?? 0;
        return {
          month: start.slice(0, 7),
          overtimeHours: hours(found?.overtimeSeconds ?? 0),
          absenteeism: expected > 0 ? pct(Math.max(0, expected - present), expected) : 0,
          avgWorkedHours: present > 0 ? round((found?.workedSeconds ?? 0) / 3600 / present) : 0,
        };
      });

      return {
        period,
        dateRange: { from, to },
        timezone: settings.timezone,
        summary: {
          employees: activeEmployees.length,
          totalWorkedHours: hours(totalWorked),
          totalOvertimeHours: hours(totalOvertime),
          avgOvertimeHours: totalPresent > 0 ? hours(totalOvertime / totalPresent) : 0,
          avgAbsenceRate: rated.length > 0 ? round(rated.reduce((sum, row) => sum + row.absenceRate, 0) / rated.length) : 0,
          avgProductivityRate: pct(totalWorked, totalWorked + totalBreak),
          punctualityRate: pct(totalPunctual, totalPresent),
          presentDays: totalPresent,
        },
        statusDistribution,
        checkinTrend,
        overtimeLeaders: perEmployee
          .filter((row) => row.overtimeSeconds > 0)
          .sort((a, b) => b.overtimeSeconds - a.overtimeSeconds)
          .slice(0, 10)
          .map((row) => ({ employeeId: row.employeeId, name: row.name, hours: hours(row.overtimeSeconds) })),
        overtimeByDepartment: [...byDepartment.values()].map((row) => ({
          department: row.department,
          hours: hours(row.overtimeSeconds),
        })),
        absenteeism: {
          byEmployee: perEmployee
            .filter((row) => row.expectedDays > 0)
            .sort((a, b) => b.absenceRate - a.absenceRate)
            .slice(0, 20)
            .map((row) => ({
              employeeId: row.employeeId,
              name: row.name,
              department: row.departmentName,
              presentDays: row.presentDays,
              absentDays: row.absentDays,
              absenceRate: row.absenceRate,
              expectedDays: row.expectedDays,
            })),
          byDepartment: [...byDepartment.values()].map((row) => ({
            department: row.department,
            expectedDays: row.expected,
            absentDays: Math.max(0, row.expected - row.present),
            rate: pct(Math.max(0, row.expected - row.present), row.expected),
          })),
        },
        departmentAttendance: [...byDepartment.values()].map((row) => ({
          team: row.department,
          score: pct(row.present, row.expected),
          productivity: pct(row.worked, row.worked + row.breaks),
        })),
        topPerformers: scored.slice(0, 10),
        trends,
      };
    });
  }

  private employeeStats(
    row: EmployeeAggregate,
    from: string,
    to: string,
    settings: AttendanceSettings,
    holidays: ReadonlySet<string>,
    today: string,
  ) {
    const until = row.leaveDate !== null && row.leaveDate < to ? row.leaveDate : to;
    const expectedDays = this.expectedDays(from, until, row.joinDate, settings, holidays, today);
    const absentDays = Math.max(0, expectedDays - row.presentDays - (row.leaveDays ?? 0));
    return {
      ...row,
      expectedDays,
      absentDays,
      absenceRate: expectedDays > 0 ? pct(absentDays, expectedDays) : 0,
    };
  }

  async report(actor: Actor, workspaceId: string, query: ReportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const visible = await this.access.visibleIds(tx, scope);
      let ids: readonly string[] | null;
      if (query.employeeId === 'all') ids = visible;
      else if (query.employeeId !== undefined) {
        this.access.assertVisible(visible, query.employeeId);
        ids = [query.employeeId];
      } else ids = [this.access.access.requireSelf(scope)];

      const settings = await this.settings.get(tx, workspaceId);
      const today = localDate(new Date(), settings.timezone);
      const to = query.to ?? today;
      const from = query.from ?? addDays(to, -89);
      const period = query.period ?? 'daily';
      const unit = period === 'weekly' ? 'week' : period === 'monthly' ? 'month' : 'day';
      const buckets = await this.queries.report(tx, workspaceId, ids, unit, from, to);
      return { period, from, to, report: buckets };
    });
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const visible = await this.access.visibleIds(tx, scope);
      const narrowed = this.access.narrow(visible, query.employeeId);
      const settings = await this.settings.get(tx, workspaceId);
      const today = localDate(new Date(), settings.timezone);
      const to = query.endDate ?? today;
      const from = query.startDate ?? addDays(to, -29);
      if (daysBetween(from, to) > 366) {
        throw new DomainError('EXPORT_RANGE_TOO_LARGE', 'Export ranges are limited to one year');
      }
      const rows = await this.queries.exportRecords(tx, workspaceId, {
        ids: narrowed.ids,
        employeeId: narrowed.employeeId,
        from,
        to,
        departmentId: query.departmentId,
      });
      const items = rows.map((row) => ({
        Date: row.workDate,
        Employee: row.employeeName,
        Department: row.departmentName ?? '',
        'Check in': formatClock(row.firstIn, settings.timezone),
        'Check out': formatClock(row.lastOut, settings.timezone),
        'Hours worked': round(row.totalWorkedSeconds / 3600),
        'Break (min)': Math.round(row.breakSeconds / 60),
        'Overtime (hrs)': round(row.overtimeSeconds / 3600),
        Status: row.status,
        'Late (min)': row.lateArrivalMinutes,
        'Early exit (min)': row.earlyDepartureMinutes,
        'Missed punches': row.missedPunches,
        Sessions: row.sessionCount,
      }));
      if (query.format === 'json') {
        return { format: 'json' as const, items, filename: '', body: '' };
      }
      const headers = Object.keys(items[0] ?? { Date: '' });
      const lines = [
        headers.join(','),
        ...items.map((item) => headers.map((header) => csvCell(item[header as keyof typeof item] ?? '')).join(',')),
      ];
      return {
        format: 'csv' as const,
        items: [],
        filename: `attendance-${from}-to-${to}.csv`,
        body: lines.join('\n'),
      };
    });
  }
}
