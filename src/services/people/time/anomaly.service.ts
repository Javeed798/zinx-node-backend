import { AuthorizationError } from '../../../errors/authorization-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import type {
  AnomalyListQuery,
  CreateAnomalyBody,
  ResolveAnomalyBody,
  ScanBody,
} from '../../../dtos/people/time/attendance.schema.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { AnomalyRepository } from '../../../repositories/people/time/anomaly.repository.js';
import {
  AttendanceSettingsRepository,
  type AttendanceSettings,
} from '../../../repositories/people/time/attendance-settings.repository.js';
import { AttendanceRepository, type RecordCore } from '../../../repositories/people/time/attendance.repository.js';
import type { TimeEmployee } from '../../../repositories/people/time/time-employee.repository.js';
import type { Actor } from '../../../types/actor.js';
import { AttendanceCalculator } from './attendance-calculator.js';
import { addDays, eachDate, localDate } from './time-clock.js';
import { ATTENDANCE_SLUG, type TimeAccess } from './time-access.js';

const LONG_DAY_SECONDS = 14 * 3600;

function severityForLate(minutes: number): string {
  return minutes > 60 ? 'high' : minutes > 30 ? 'medium' : 'low';
}

export class AnomalyService {
  private readonly anomalies = new AnomalyRepository();
  private readonly settings = new AttendanceSettingsRepository();
  private readonly attendance = new AttendanceRepository();
  private readonly calculator = new AttendanceCalculator();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: TimeAccess,
  ) {}

  // --- API -----------------------------------------------------------------------

  async list(actor: Actor, workspaceId: string, query: AnomalyListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const visible = await this.access.visibleIds(tx, scope);
      const narrowed = this.access.narrow(visible, query.employeeId);
      const found = await this.anomalies.list(
        tx,
        workspaceId,
        {
          ids: narrowed.ids,
          employeeId: narrowed.employeeId,
          kind: query.kind,
          resolved: query.resolved === undefined ? undefined : query.resolved === 'true',
          from: query.from,
          to: query.to,
        },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateAnomalyBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const employee = await this.access.employeeOrThrow(tx, scope, body.employeeId);
      if (!scope.isHr && employee.managerId !== scope.selfEmployeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only HR or the manager can flag an anomaly');
      }
      const id = await this.anomalies.insertManual(tx, {
        workspaceId,
        employeeId: employee.id,
        workDate: body.date,
        kind: body.kind,
        severity: body.severity ?? 'medium',
        description: body.description,
      });
      const row = await this.anomalies.find(tx, workspaceId, id);
      return { anomaly: row };
    });
  }

  async resolve(actor: Actor, workspaceId: string, id: string, body: ResolveAnomalyBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const found = await this.anomalies.find(tx, workspaceId, id);
      if (found === null) throw new NotFoundError('Anomaly', id);
      const employee = await this.access.employeeOrThrow(tx, scope, found.employeeId);
      // The person themselves may acknowledge their own finding; HR and the manager may too.
      const isOwner = employee.id === scope.selfEmployeeId;
      if (!isOwner && !this.access.canReview(scope, employee)) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot resolve this anomaly');
      }
      await this.anomalies.setResolved(tx, id, body.resolved !== false, actor.userId, body.note ?? null);
      return { anomaly: await this.anomalies.find(tx, workspaceId, id) };
    });
  }

  async scan(actor: Actor, workspaceId: string, body: ScanBody) {
    await this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      this.access.access.requireHr(scope);
    });
    return this.scanWorkspace(workspaceId, body);
  }

  // --- Reusable from the HR scheduler --------------------------------------------

  /**
   * Evaluates attendance records and absences for a date range (default: yesterday and
   * today in the workspace timezone). Idempotent: re-running never duplicates findings.
   */
  async scanWorkspace(
    workspaceId: string,
    range: { from?: string; to?: string } = {},
  ): Promise<{ from: string; to: string; recordsEvaluated: number; created: number; absent: number }> {
    return this.sql.run(async (tx) => {
      const settings = await this.settings.get(tx, workspaceId);
      const today = localDate(new Date(), settings.timezone);
      const to = range.to ?? today;
      const from = range.from ?? addDays(today, -1);
      const dates = eachDate(from, to).slice(0, 62);

      const employees = await this.access.employees.listActive(tx, workspaceId, null);
      const byId = new Map(employees.map((employee) => [employee.id, employee]));
      const holidays = new Set((await this.access.employees.holidays(tx, workspaceId, from, to)).map((h) => h.date));

      let recordsEvaluated = 0;
      let created = 0;
      let absent = 0;

      for (const date of dates) {
        const records = await tx.query<{ id: string }>(
          `SELECT id FROM peo_attendance_records WHERE workspace_id = $1 AND work_date = $2::date`,
          [workspaceId, date],
        );
        for (const row of records) {
          const record = await this.attendance.findRecord(tx, workspaceId, row.id);
          if (record === null) continue;
          const employee = byId.get(record.employeeId) ?? (await this.access.employees.find(tx, workspaceId, record.employeeId));
          if (employee === null) continue;
          const result = await this.evaluateRecord(tx, record, employee, settings);
          recordsEvaluated += 1;
          created += result.created;
        }

        // A day only counts as missed once it is over.
        if (date >= today || holidays.has(date)) continue;
        for (const candidate of await this.anomalies.absentOn(tx, workspaceId, date)) {
          const employee = byId.get(candidate.employeeId);
          if (employee === undefined) continue;
          const expected = await this.calculator.expected(tx, employee.id, date, settings);
          if (!expected.isWorkingDay) continue;
          const result = await this.anomalies.upsertAuto(tx, {
            workspaceId,
            employeeId: employee.id,
            workDate: date,
            kind: 'absent',
            severity: 'medium',
            description: `${employee.name} has no attendance on ${date}`,
          });
          absent += 1;
          if (result.created) created += 1;
        }
      }

      // Pattern: three or more late arrivals inside a rolling week.
      for (const employee of employees) {
        const late = await this.anomalies.lateDaysSince(tx, employee.id, addDays(to, -6), to);
        if (late >= 3) {
          const result = await this.anomalies.upsertAuto(tx, {
            workspaceId,
            employeeId: employee.id,
            workDate: to,
            kind: 'pattern_anomaly',
            severity: late >= 5 ? 'high' : 'medium',
            description: `${employee.name} arrived late on ${late} of the last 7 days`,
          });
          if (result.created) created += 1;
        }
      }

      return { from, to, recordsEvaluated, created, absent };
    });
  }

  /**
   * Re-derives auto findings for one record. Findings that no longer apply (e.g. after an
   * approved correction) are closed automatically.
   */
  async evaluateRecord(
    tx: SqlExecutor,
    record: RecordCore,
    employee: TimeEmployee,
    settings: AttendanceSettings,
  ): Promise<{ created: number; kinds: string[] }> {
    const findings: { kind: string; severity: string; description: string }[] = [];
    if (record.lateArrivalMinutes > 0) {
      findings.push({
        kind: 'late_arrival',
        severity: severityForLate(record.lateArrivalMinutes),
        description: `${employee.name} checked in ${record.lateArrivalMinutes} minutes late`,
      });
    }
    if (record.earlyDepartureMinutes > settings.earlyDepartureFlagMinutes) {
      findings.push({
        kind: 'early_departure',
        severity: record.earlyDepartureMinutes > 120 ? 'high' : 'medium',
        description: `${employee.name} left ${record.earlyDepartureMinutes} minutes before the end of the shift`,
      });
    }
    if (record.missedPunches > 0) {
      findings.push({
        kind: 'missed_punch',
        severity: 'high',
        description: `${employee.name} has ${record.missedPunches} missed punch(es) — a correction may be needed`,
      });
    }
    if (record.breakSeconds / 60 > settings.excessiveBreakMinutes) {
      findings.push({
        kind: 'excessive_break',
        severity: 'medium',
        description: `${employee.name} took ${Math.round(record.breakSeconds / 60)} minutes of breaks (limit ${settings.excessiveBreakMinutes})`,
      });
    }
    if (record.totalWorkedSeconds > LONG_DAY_SECONDS) {
      findings.push({
        kind: 'long_session',
        severity: 'high',
        description: `${employee.name} logged ${(record.totalWorkedSeconds / 3600).toFixed(1)} hours in one day`,
      });
    }

    let created = 0;
    for (const finding of findings) {
      const result = await this.anomalies.upsertAuto(tx, {
        workspaceId: record.workspaceId,
        employeeId: employee.id,
        workDate: record.workDate,
        ...finding,
      });
      if (result.created) created += 1;
    }
    await this.anomalies.autoResolveExcept(
      tx,
      employee.id,
      record.workDate,
      findings.map((finding) => finding.kind),
    );
    return { created, kinds: findings.map((finding) => finding.kind) };
  }
}
