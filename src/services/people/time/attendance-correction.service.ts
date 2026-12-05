import type {
  CorrectionBody,
  CorrectionListQuery,
  DecisionBody,
} from '../../../dtos/people/time/attendance.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { DomainError } from '../../../errors/domain-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import {
  AttendanceSettingsRepository,
  type AttendanceSettings,
} from '../../../repositories/people/time/attendance-settings.repository.js';
import { AttendanceRepository } from '../../../repositories/people/time/attendance.repository.js';
import { CorrectionRepository, type CorrectionRow } from '../../../repositories/people/time/correction.repository.js';
import type { TimeEmployee } from '../../../repositories/people/time/time-employee.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleNotifier } from '../people-notifier.js';
import type { PeopleScope } from '../people-access.js';
import { AttendanceCalculator } from './attendance-calculator.js';
import type { AnomalyService } from './anomaly.service.js';
import { addDays, daysBetween, hhmmToMinutes, localDate, zonedToUtc } from './time-clock.js';
import { ATTENDANCE_SLUG, type TimeAccess } from './time-access.js';

const MAX_AGE_DAYS = 90;

/** Correction requests: file, approve (which rewrites the day), reject, cancel. */
export class AttendanceCorrectionService {
  private readonly corrections = new CorrectionRepository();
  private readonly attendance = new AttendanceRepository();
  private readonly settingsRepo = new AttendanceSettingsRepository();
  private readonly calculator = new AttendanceCalculator();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: TimeAccess,
    private readonly anomalies: AnomalyService,
    private readonly notifier: PeopleNotifier,
  ) {}

  async list(actor: Actor, workspaceId: string, query: CorrectionListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      let ids: readonly string[] | null;
      if (query.view === 'review') {
        await this.access.requireManagerOrHr(tx, scope);
        ids = scope.isHr ? null : await this.access.reportIds(tx, scope);
      } else {
        ids = [this.access.access.requireSelf(scope)];
      }
      const narrowed = this.access.narrow(ids, query.employeeId);
      const found = await this.corrections.list(
        tx,
        workspaceId,
        { ids: narrowed.ids, status: query.status, employeeId: narrowed.employeeId },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async create(actor: Actor, workspaceId: string, body: CorrectionBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const employee = await this.access.actingFor(tx, scope, body.employeeId);
      const settings = await this.settingsRepo.get(tx, workspaceId);
      const today = localDate(new Date(), settings.timezone);

      const dates = [...new Set(body.dates ?? [body.date!])].sort();
      for (const date of dates) {
        if (date > today) throw new DomainError('CORRECTION_FUTURE_DATE', `${date} is in the future`);
        if (daysBetween(date, today) > MAX_AGE_DAYS) {
          throw new DomainError('CORRECTION_TOO_OLD', `Corrections can only go back ${MAX_AGE_DAYS} days`);
        }
        if (date < employee.joinDate) {
          throw new DomainError('CORRECTION_BEFORE_JOIN', `${date} is before the employee joined`);
        }
      }

      const id = await this.corrections.insert(tx, {
        workspaceId,
        employeeId: employee.id,
        dates,
        startTime: body.startTime ?? null,
        endTime: body.endTime ?? null,
        reason: body.reason,
        requestedBy: actor.userId,
        device: body.device ?? null,
        geo: body.geo ?? null,
      });
      await this.settingsRepo.audit(tx, {
        workspaceId,
        employeeId: employee.id,
        actorId: actor.userId,
        action: 'CORRECTION_REQUEST',
        metadata: { correctionId: id, dates },
      });

      const onBehalf = employee.id !== scope.selfEmployeeId;
      if (onBehalf) {
        // HR filing for someone else is the approval: apply it straight away.
        const row = (await this.corrections.find(tx, workspaceId, id))!;
        await this.decideApprove(tx, scope, actor, employee, row, settings, 'Entered by HR');
      } else {
        const recipients = await this.access.reviewerUsers(tx, this.notifier, workspaceId, employee, ATTENDANCE_SLUG);
        await this.notifier.notifyMany(tx, recipients, {
          workspaceId,
          kind: 'attendance.correction_requested',
          title: 'Attendance correction requested',
          body: `${employee.name} requested a correction for ${dates.join(', ')}.`,
          actionUrl: this.access.url(scope, 'attendance'),
          actorId: actor.userId,
        });
      }
      return { correction: await this.corrections.find(tx, workspaceId, id) };
    });
  }

  async approve(actor: Actor, workspaceId: string, id: string, body: DecisionBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const { row, employee } = await this.loadPending(tx, scope, id);
      this.access.requireReviewer(scope, employee);
      const settings = await this.settingsRepo.get(tx, workspaceId);
      await this.decideApprove(tx, scope, actor, employee, row, settings, body.note ?? null);
      return { correction: await this.corrections.find(tx, workspaceId, id) };
    });
  }

  async reject(actor: Actor, workspaceId: string, id: string, body: DecisionBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const { employee } = await this.loadPending(tx, scope, id);
      this.access.requireReviewer(scope, employee);
      await this.corrections.decide(tx, id, 'rejected', actor.userId, body.note ?? null);
      await this.settingsRepo.audit(tx, {
        workspaceId,
        employeeId: employee.id,
        actorId: actor.userId,
        action: 'CORRECTION_REJECT',
        metadata: { correctionId: id },
      });
      if (employee.userId) {
        await this.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: 'attendance.correction_rejected',
          title: 'Correction rejected',
          body: body.note ? `Your correction request was rejected: ${body.note}` : 'Your correction request was rejected.',
          actionUrl: this.access.url(scope, 'attendance'),
          actorId: actor.userId,
        });
      }
      return { correction: await this.corrections.find(tx, workspaceId, id) };
    });
  }

  async cancel(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const { row } = await this.loadPending(tx, scope, id);
      if (row.employeeId !== scope.selfEmployeeId && !scope.isHr) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only the requester can cancel this');
      }
      await this.corrections.decide(tx, id, 'cancelled', actor.userId, null);
      return { correction: await this.corrections.find(tx, workspaceId, id) };
    });
  }

  private async loadPending(tx: SqlExecutor, scope: PeopleScope, id: string) {
    const row = await this.corrections.find(tx, scope.workspaceId, id);
    if (row === null) throw new NotFoundError('Correction request', id);
    if (row.status !== 'pending') throw new ConflictError('ALREADY_DECIDED', `This request is already ${row.status}`);
    const employee = await this.access.employeeOrThrow(tx, scope, row.employeeId);
    return { row, employee };
  }

  private async decideApprove(
    tx: SqlExecutor,
    scope: PeopleScope,
    actor: Actor,
    employee: TimeEmployee,
    row: CorrectionRow,
    settings: AttendanceSettings,
    note: string | null,
  ): Promise<void> {
    for (const date of row.dates) {
      await this.applyToDay(tx, scope, actor, employee, row, date, settings);
    }
    await this.corrections.decide(tx, row.id, 'approved', actor.userId, note);
    await this.settingsRepo.audit(tx, {
      workspaceId: scope.workspaceId,
      employeeId: employee.id,
      actorId: actor.userId,
      action: 'CORRECTION_APPROVE',
      metadata: { correctionId: row.id, dates: row.dates },
    });
    if (employee.userId) {
      await this.notifier.notify(tx, {
        userId: employee.userId,
        workspaceId: scope.workspaceId,
        kind: 'attendance.correction_approved',
        title: 'Correction approved',
        body: `Your attendance for ${row.dates.join(', ')} was updated.`,
        actionUrl: this.access.url(scope, 'attendance'),
        actorId: actor.userId,
      });
    }
  }

  /** Rewrites one day: moves the first start / last end, or adds a manual session. */
  private async applyToDay(
    tx: SqlExecutor,
    scope: PeopleScope,
    actor: Actor,
    employee: TimeEmployee,
    row: CorrectionRow,
    date: string,
    settings: AttendanceSettings,
  ): Promise<void> {
    const startAt = row.startTime ? zonedToUtc(date, row.startTime, settings.timezone) : null;
    let endAt: Date | null = null;
    if (row.endTime) {
      const overnight = row.startTime !== null && hhmmToMinutes(row.endTime) <= hhmmToMinutes(row.startTime);
      endAt = zonedToUtc(overnight ? addDays(date, 1) : date, row.endTime, settings.timezone);
    }
    const now = new Date();
    if ((startAt && startAt > now) || (endAt && endAt > now)) {
      throw new DomainError('CORRECTION_IN_FUTURE', `The corrected time on ${date} has not happened yet`);
    }

    const shift = await this.attendance.effectiveShift(tx, employee.id, date);
    const record = await this.attendance.upsertRecord(tx, {
      workspaceId: scope.workspaceId,
      employeeId: employee.id,
      workDate: date,
      shiftId: shift?.id ?? null,
    });
    const sessions = await this.attendance.sessionsForRecord(tx, record.id);

    if (sessions.length === 0) {
      if (startAt === null || endAt === null) {
        throw new DomainError(
          'CORRECTION_NEEDS_BOTH_TIMES',
          `There is no attendance on ${date}, so both a start and an end time are needed`,
        );
      }
      if (endAt <= startAt) throw new DomainError('CORRECTION_INVALID_RANGE', `End must be after start on ${date}`);
      await this.attendance.insertSession(tx, {
        workspaceId: scope.workspaceId,
        recordId: record.id,
        employeeId: employee.id,
        source: 'manual',
        deviceId: null,
        locationId: null,
        latitude: null,
        longitude: null,
        startedAt: startAt,
        endedAt: endAt,
      });
    } else {
      const first = sessions[0]!;
      const last = sessions[sessions.length - 1]!;
      if (startAt !== null) {
        const firstEnd = first.endedAt ?? now;
        if (startAt >= firstEnd) {
          throw new DomainError('CORRECTION_INVALID_RANGE', `Start must be before the first session ends on ${date}`);
        }
        await this.attendance.setSessionTimes(tx, first.id, { startedAt: startAt });
      }
      if (endAt !== null) {
        const lastStart = last.id === first.id && startAt !== null ? startAt : last.startedAt;
        if (endAt <= lastStart) throw new DomainError('CORRECTION_INVALID_RANGE', `End must be after start on ${date}`);
        if (last.endedAt === null) {
          await this.attendance.closeOpenBreaks(tx, last.id, endAt);
          await this.attendance.closeSession(tx, last.id, endAt, { latitude: null, longitude: null, auto: false });
        } else {
          await this.attendance.setSessionTimes(tx, last.id, { endedAt: endAt });
        }
      }
    }

    const result = await this.calculator.recompute(tx, record, employee, settings);
    await this.anomalies.evaluateRecord(tx, result.record, employee, settings);
    await this.settingsRepo.audit(tx, {
      workspaceId: scope.workspaceId,
      employeeId: employee.id,
      actorId: actor.userId,
      action: 'RECORD_CORRECTED',
      metadata: { correctionId: row.id, date, start: row.startTime, end: row.endTime },
    });
  }
}
