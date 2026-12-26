import { randomUUID } from 'node:crypto';

import type {
  CreateLeaveRequestBody,
  ListLeaveRequestsQuery,
  PreviewLeaveQuery,
} from '../../dtos/people/leave.schema.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { LeaveEmployee, LeaveTypeRow } from '../../repositories/people/leave-config.repository.js';
import {
  LeaveRequestRepository,
  type DayPart,
  type LeaveRequestRow,
  type RequestFilter,
} from '../../repositories/people/leave-request.repository.js';
import type { Actor } from '../../types/actor.js';
import {
  countLeaveDays,
  diffDays,
  LEAVE_SLUG,
  LeaveAccess,
  leaveUrl,
  round2,
  todayIso,
  yearOf,
  type LeaveScope,
} from './leave-common.js';
import type { LeaveContext, LeaveLedger } from './leave-ledger.js';
import type { PeopleNotifier } from './people-notifier.js';

type Issue = { code: string; message: string; conflict?: boolean };

export type Evaluation = {
  year: number;
  days: number;
  lopDays: number;
  reserveDays: number;
  available: number | null;
  countedDates: string[];
  skippedWeekends: string[];
  skippedHolidays: string[];
  issues: Issue[];
};

type EvalInput = {
  startDate: string;
  endDate: string;
  dayPart: DayPart;
  reason?: string | null | undefined;
  attachments: unknown[];
};

function describeRange(row: Pick<LeaveRequestRow, 'startDate' | 'endDate' | 'dayPart'>): string {
  const fmt = (day: string) =>
    new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const part = row.dayPart === 'full' ? '' : row.dayPart === 'first_half' ? ' (morning)' : ' (afternoon)';
  return row.startDate === row.endDate ? `${fmt(row.startDate)}${part}` : `${fmt(row.startDate)} to ${fmt(row.endDate)}`;
}

export class LeaveRequestService {
  private readonly requests = new LeaveRequestRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: LeaveAccess,
    private readonly ledger: LeaveLedger,
    private readonly notifier: PeopleNotifier,
  ) {}

  // -- reads ---------------------------------------------------------------

  async list(actor: Actor, workspaceId: string, query: ListLeaveRequestsQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const filter: RequestFilter = {
        status: query.status,
        leaveTypeId: query.leaveTypeId,
        departmentId: query.departmentId,
        from: query.from,
        to: query.to,
        search: query.search,
        employeeId: query.employeeId,
      };
      if (query.scope === 'mine') {
        filter.employeeId = this.access.requireSelf(scope);
      } else if (query.scope === 'all') {
        this.access.requireHr(scope);
      } else {
        // team / approvals: HR sees the whole workspace, a manager only their reports.
        if (query.scope === 'approvals') filter.status = 'pending';
        if (!scope.isHr) {
          if (!scope.isManager || scope.selfEmployeeId === null) return pageOf([], 0, page);
          filter.managerId = scope.selfEmployeeId;
        } else if (query.scope === 'team' && scope.selfEmployeeId !== null) {
          filter.managerId = scope.selfEmployeeId;
        }
      }
      const found = await this.requests.list(tx, workspaceId, filter, page);
      return pageOf(
        found.items.map((row) => this.decorate(scope, row)),
        found.total,
        page,
      );
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      return this.load(tx, scope, id);
    });
  }

  /** Working days, balance impact and every rule violation, without saving anything. */
  async preview(actor: Actor, workspaceId: string, query: PreviewLeaveQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const employee = await this.targetEmployee(tx, scope, query.employeeId);
      const context = await this.ledger.context(tx, workspaceId);
      const type = this.activeType(context, query.leaveTypeId);
      const evaluation = await this.evaluate(tx, scope, employee, type, context, { ...query, reason: 'preview', attachments: [] }, false);
      // A preview should not nag about fields the form has not asked for yet.
      const issues = evaluation.issues.filter((i) => i.code !== 'REASON_REQUIRED' && i.code !== 'ATTACHMENT_REQUIRED');
      return { ...evaluation, issues, leaveType: { id: type.id, name: type.name, isPaid: type.isPaid } };
    });
  }

  // -- writes --------------------------------------------------------------

  async create(actor: Actor, workspaceId: string, input: CreateLeaveRequestBody) {
    const id = await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const employee = await this.targetEmployee(tx, scope, input.employeeId);
      const context = await this.ledger.context(tx, workspaceId);
      const type = this.activeType(context, input.leaveTypeId);

      await this.requests.lockEmployee(tx, employee.id);
      const evaluation = await this.evaluate(tx, scope, employee, type, context, input, true);
      const issue = evaluation.issues[0];
      if (issue !== undefined) {
        if (issue.conflict) throw new ConflictError(issue.code, issue.message);
        throw new DomainError(issue.code, issue.message, { issues: evaluation.issues });
      }

      const requestId = await this.requests.insert(tx, {
        workspaceId,
        employeeId: employee.id,
        leaveTypeId: type.id,
        startDate: input.startDate,
        endDate: input.endDate,
        dayPart: input.dayPart,
        days: evaluation.days,
        lopDays: evaluation.lopDays,
        balanceYear: evaluation.year,
        reason: input.reason ?? null,
        attachments: input.attachments,
        createdBy: actor.userId,
      });
      if (evaluation.reserveDays > 0) {
        await this.ledger.move(tx, {
          workspaceId,
          employeeId: employee.id,
          leaveTypeId: type.id,
          year: evaluation.year,
          entryType: 'request_reserved',
          delta: { pending: evaluation.reserveDays },
          referenceType: 'leave_request',
          referenceId: requestId,
          actorUserId: actor.userId,
        });
      }
      await this.requests.addApproval(tx, {
        requestId,
        action: 'submitted',
        actorUserId: actor.userId,
        actorEmployeeId: scope.selfEmployeeId,
        comment: null,
      });

      const range = describeRange({ startDate: input.startDate, endDate: input.endDate, dayPart: input.dayPart });
      const body = `${employee.name} requested ${evaluation.days} day(s) of ${type.name}: ${range}.`;
      const approvers =
        employee.managerUserId !== null
          ? [employee.managerUserId]
          : await this.notifier.hrRecipients(tx, workspaceId, LEAVE_SLUG);
      await this.notifier.notifyMany(tx, approvers, {
        workspaceId,
        kind: 'leave.requested',
        title: 'New leave request',
        body,
        actionUrl: leaveUrl(scope),
        metadata: { requestId },
        actorId: actor.userId,
      });
      if (employee.userId !== null && employee.id !== scope.selfEmployeeId) {
        await this.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: 'leave.requested',
          title: 'Leave requested on your behalf',
          body,
          actionUrl: leaveUrl(scope),
          metadata: { requestId },
          actorId: actor.userId,
        });
      }
      await this.ledger.sync(tx, employee.id, evaluation.year);
      return requestId;
    });
    return this.get(actor, workspaceId, id);
  }

  async approve(actor: Actor, workspaceId: string, id: string, comment: string | null | undefined) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.lockPending(tx, workspaceId, id);
      this.access.requireDecider(scope, { id: row.employeeId, managerId: row.managerId });
      const reserve = round2(row.days - row.lopDays);
      if (reserve > 0) {
        await this.ledger.move(tx, {
          workspaceId,
          employeeId: row.employeeId,
          leaveTypeId: row.leaveTypeId,
          year: row.balanceYear,
          entryType: 'request_used',
          delta: { pending: -reserve, used: reserve },
          referenceType: 'leave_request',
          referenceId: id,
          note: 'Approved',
          actorUserId: actor.userId,
        });
      }
      await this.requests.setStatus(tx, id, 'approved', {
        employeeId: scope.selfEmployeeId,
        userId: actor.userId,
        note: comment ?? null,
      });
      await this.requests.addApproval(tx, {
        requestId: id,
        action: 'approved',
        actorUserId: actor.userId,
        actorEmployeeId: scope.selfEmployeeId,
        comment: comment ?? null,
      });
      await this.tellEmployee(tx, scope, row, actor.userId, 'approved', comment ?? null);
      await this.markAttendance(tx, row);
      await this.ledger.sync(tx, row.employeeId, row.balanceYear);
    });
    return this.get(actor, workspaceId, id);
  }

  async reject(actor: Actor, workspaceId: string, id: string, reason: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.lockPending(tx, workspaceId, id);
      this.access.requireDecider(scope, { id: row.employeeId, managerId: row.managerId });
      await this.release(tx, row, 'request_released', actor.userId, 'Rejected');
      await this.requests.setStatus(tx, id, 'rejected', {
        employeeId: scope.selfEmployeeId,
        userId: actor.userId,
        note: reason,
      });
      await this.requests.addApproval(tx, {
        requestId: id,
        action: 'rejected',
        actorUserId: actor.userId,
        actorEmployeeId: scope.selfEmployeeId,
        comment: reason,
      });
      await this.tellEmployee(tx, scope, row, actor.userId, 'rejected', reason);
      await this.ledger.sync(tx, row.employeeId, row.balanceYear);
    });
    return this.get(actor, workspaceId, id);
  }

  /** The employee (or HR) withdraws a request; approved leave is given back to the balance. */
  async cancel(actor: Actor, workspaceId: string, id: string, reason: string | null | undefined) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const row = await this.requests.find(tx, workspaceId, id, true);
      if (row === null) throw new NotFoundError('Leave request', id);
      const own = scope.selfEmployeeId === row.employeeId;
      if (!own && !scope.isHr) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can only cancel your own leave');
      }
      if (row.status !== 'pending' && row.status !== 'approved') {
        throw new ConflictError('LEAVE_NOT_CANCELLABLE', `A ${row.status} request cannot be cancelled`);
      }
      if (row.status === 'approved' && !scope.isHr && row.startDate < todayIso()) {
        throw new DomainError('LEAVE_ALREADY_STARTED', 'This leave has already started. Ask HR to cancel it.');
      }
      await this.giveBack(tx, row, actor.userId, 'Cancelled', 'Approved leave cancelled');
      await this.clearAttendance(tx, row.id);
      await this.requests.setStatus(tx, id, 'cancelled', {
        employeeId: scope.selfEmployeeId,
        userId: actor.userId,
        note: reason ?? null,
      });
      await this.requests.addApproval(tx, {
        requestId: id,
        action: 'cancelled',
        actorUserId: actor.userId,
        actorEmployeeId: scope.selfEmployeeId,
        comment: reason ?? null,
      });
      const range = describeRange(row);
      if (own) {
        const recipients = row.managerUserId !== null ? [row.managerUserId] : await this.notifier.hrRecipients(tx, workspaceId, LEAVE_SLUG);
        await this.notifier.notifyMany(tx, recipients, {
          workspaceId,
          kind: 'leave.cancelled',
          title: 'Leave cancelled',
          body: `${row.employeeName} cancelled ${row.leaveTypeName} (${range}).`,
          actionUrl: leaveUrl(scope),
          metadata: { requestId: id },
          actorId: actor.userId,
        });
      } else {
        await this.tellEmployee(tx, scope, row, actor.userId, 'cancelled', reason ?? null);
      }
      await this.ledger.sync(tx, row.employeeId, row.balanceYear);
    });
    return this.get(actor, workspaceId, id);
  }

  /**
   * Employee exit: requests that start after the last working day are withdrawn (balance given
   * back). Leave that straddles the last day is left alone and reported for HR to settle.
   */
  async withdrawAfter(
    tx: SqlExecutor,
    workspaceId: string,
    employeeId: string,
    lastDay: string,
    actorUserId: string,
  ): Promise<{ withdrawn: number; straddling: number }> {
    const rows = await tx.query<{ id: string; startDate: string }>(
      `SELECT id, to_char(start_date, 'YYYY-MM-DD') AS "startDate"
         FROM peo_leave_requests
        WHERE workspace_id = $1 AND employee_id = $2 AND status IN ('pending', 'approved') AND end_date > $3::date`,
      [workspaceId, employeeId, lastDay],
    );
    let withdrawn = 0;
    const years = new Set<number>();
    for (const candidate of rows) {
      if (candidate.startDate <= lastDay) continue;
      const row = await this.requests.find(tx, workspaceId, candidate.id, true);
      if (row === null || (row.status !== 'pending' && row.status !== 'approved')) continue;
      await this.giveBack(tx, row, actorUserId, 'Withdrawn: employee left', 'Approved leave withdrawn: employee left');
      await this.clearAttendance(tx, row.id);
      await this.requests.setStatus(tx, row.id, 'cancelled', { employeeId: null, userId: actorUserId, note: 'Employee left' });
      await this.requests.addApproval(tx, {
        requestId: row.id,
        action: 'cancelled',
        actorUserId,
        actorEmployeeId: null,
        comment: 'Withdrawn automatically: the employee left before this leave.',
      });
      years.add(row.balanceYear);
      withdrawn += 1;
    }
    for (const year of years) await this.ledger.sync(tx, employeeId, year);
    return { withdrawn, straddling: rows.length - withdrawn };
  }

  // -- internals -----------------------------------------------------------

  /**
   * Approved full-day leave goes on the attendance register as `leave` (working days only), so
   * attendance and absence reports agree with leave. Days someone actually worked are left as is.
   */
  private async markAttendance(tx: SqlExecutor, row: LeaveRequestRow): Promise<void> {
    if (row.dayPart !== 'full') return;
    const context = await this.ledger.context(tx, row.workspaceId);
    const holidays = new Set(await this.ledger.config.holidayDates(tx, row.workspaceId, row.startDate, row.endDate));
    const { countedDates } = countLeaveDays({
      startDate: row.startDate,
      endDate: row.endDate,
      dayPart: 'full',
      weekendDays: context.settings.weekendDays,
      holidays,
      countWeekends: false,
      countHolidays: false,
    });
    for (const day of countedDates) {
      await tx.query(
        `INSERT INTO peo_attendance_records (id, workspace_id, employee_id, work_date, status, notes, leave_request_id)
         VALUES ($1, $2, $3, $4, 'leave', $5, $6)
         ON CONFLICT (employee_id, work_date) DO UPDATE
           SET status = 'leave', leave_request_id = EXCLUDED.leave_request_id, notes = EXCLUDED.notes, updated_at = now()
         WHERE peo_attendance_records.total_worked_seconds = 0 AND peo_attendance_records.status IN ('absent', 'leave')`,
        [randomUUID(), row.workspaceId, row.employeeId, day, row.leaveTypeName, row.id],
      );
    }
  }

  /** Takes leave back off the register (rows nobody clocked into). */
  private async clearAttendance(tx: SqlExecutor, requestId: string): Promise<void> {
    await tx.query(
      `DELETE FROM peo_attendance_records r
        WHERE r.leave_request_id = $1 AND r.status = 'leave' AND r.total_worked_seconds = 0
          AND NOT EXISTS (SELECT 1 FROM peo_attendance_sessions s WHERE s.record_id = r.id)`,
      [requestId],
    );
  }

  /** Returns a pending reservation or approved usage to the balance. */
  private async giveBack(tx: SqlExecutor, row: LeaveRequestRow, actorUserId: string, pendingNote: string, approvedNote: string) {
    const reserve = round2(row.days - row.lopDays);
    if (reserve <= 0) return;
    if (row.status === 'pending') {
      await this.release(tx, row, 'request_released', actorUserId, pendingNote);
      return;
    }
    await this.ledger.move(tx, {
      workspaceId: row.workspaceId,
      employeeId: row.employeeId,
      leaveTypeId: row.leaveTypeId,
      year: row.balanceYear,
      entryType: 'request_restored',
      delta: { used: -reserve },
      referenceType: 'leave_request',
      referenceId: row.id,
      note: approvedNote,
      actorUserId,
    });
  }

  private async load(tx: SqlExecutor, scope: LeaveScope, id: string) {
    const row = await this.requests.find(tx, scope.workspaceId, id);
    if (row === null) throw new NotFoundError('Leave request', id);
    this.access.requireView(scope, { id: row.employeeId, managerId: row.managerId });
    return { ...this.decorate(scope, row), approvals: await this.requests.approvals(tx, id) };
  }

  private decorate(scope: LeaveScope, row: LeaveRequestRow) {
    const self = scope.selfEmployeeId;
    const own = self !== null && self === row.employeeId;
    const manages = self !== null && row.managerId === self;
    const canApprove = row.status === 'pending' && (scope.isHr || manages) && (!own || scope.privileged);
    const canCancel =
      (row.status === 'pending' || row.status === 'approved') &&
      (scope.isHr || (own && (row.status === 'pending' || row.startDate >= todayIso())));
    return { ...row, canApprove, canCancel };
  }

  private async lockPending(tx: SqlExecutor, workspaceId: string, id: string): Promise<LeaveRequestRow> {
    const row = await this.requests.find(tx, workspaceId, id, true);
    if (row === null) throw new NotFoundError('Leave request', id);
    if (row.status !== 'pending') {
      throw new ConflictError('LEAVE_NOT_PENDING', `This request is already ${row.status}`);
    }
    return row;
  }

  private async release(
    tx: SqlExecutor,
    row: LeaveRequestRow,
    entryType: 'request_released',
    actorUserId: string,
    note: string,
  ): Promise<void> {
    const reserve = round2(row.days - row.lopDays);
    if (reserve <= 0) return;
    await this.ledger.move(tx, {
      workspaceId: row.workspaceId,
      employeeId: row.employeeId,
      leaveTypeId: row.leaveTypeId,
      year: row.balanceYear,
      entryType,
      delta: { pending: -reserve },
      referenceType: 'leave_request',
      referenceId: row.id,
      note,
      actorUserId,
    });
  }

  private async tellEmployee(
    tx: SqlExecutor,
    scope: LeaveScope,
    row: LeaveRequestRow,
    actorUserId: string,
    outcome: 'approved' | 'rejected' | 'cancelled',
    note: string | null,
  ): Promise<void> {
    if (row.employeeUserId === null) return;
    const title = { approved: 'Leave approved', rejected: 'Leave rejected', cancelled: 'Leave cancelled by HR' }[outcome];
    await this.notifier.notify(tx, {
      userId: row.employeeUserId,
      workspaceId: row.workspaceId,
      kind: `leave.${outcome}`,
      title,
      body: `Your ${row.leaveTypeName} (${describeRange(row)}) was ${outcome}.${note ? ` ${note}` : ''}`,
      actionUrl: leaveUrl(scope),
      metadata: { requestId: row.id, status: outcome },
      actorId: actorUserId,
    });
  }

  /** Who the request is for: yourself, or (HR only) someone else. */
  private async targetEmployee(tx: SqlExecutor, scope: LeaveScope, employeeId: string | undefined): Promise<LeaveEmployee> {
    let targetId: string;
    if (employeeId !== undefined && employeeId !== scope.selfEmployeeId) {
      this.access.requireHr(scope, 'Only HR can file leave on behalf of someone else');
      targetId = employeeId;
    } else {
      targetId = this.access.requireSelf(scope);
    }
    const employee = await this.ledger.config.employee(tx, scope.workspaceId, targetId);
    if (employee === null) throw new NotFoundError('Employee', targetId);
    if (employee.status !== 'active' && employee.status !== 'on_leave') {
      throw new DomainError('EMPLOYEE_NOT_ACTIVE', 'Leave can only be requested for active employees');
    }
    return employee;
  }

  private activeType(context: LeaveContext, id: string): LeaveTypeRow {
    const type = context.types.find((entry) => entry.id === id && entry.isActive);
    if (type === undefined) throw new NotFoundError('Leave type', id);
    return type;
  }

  /** Applies every leave rule; callers decide whether violations throw or are just listed. */
  async evaluate(
    tx: SqlExecutor,
    scope: LeaveScope,
    employee: LeaveEmployee,
    type: LeaveTypeRow,
    context: LeaveContext,
    input: EvalInput,
    ensure: boolean,
  ): Promise<Evaluation> {
    const issues: Issue[] = [];
    const today = todayIso();
    const year = yearOf(input.startDate);
    const empty: Evaluation = {
      year,
      days: 0,
      lopDays: 0,
      reserveDays: 0,
      available: null,
      countedDates: [],
      skippedWeekends: [],
      skippedHolidays: [],
      issues,
    };
    if (input.endDate < input.startDate || diffDays(input.startDate, input.endDate) > 365) {
      issues.push({ code: 'INVALID_RANGE', message: 'Choose a valid date range (at most one year)' });
      return empty;
    }
    if (input.dayPart !== 'full') {
      if (!type.allowHalfDay) issues.push({ code: 'HALF_DAY_NOT_ALLOWED', message: `${type.name} cannot be taken as a half day` });
      if (input.startDate !== input.endDate) issues.push({ code: 'HALF_DAY_RANGE', message: 'A half day must be a single date' });
    }
    if (type.requiresReason && !input.reason?.trim()) {
      issues.push({ code: 'REASON_REQUIRED', message: `${type.name} needs a reason` });
    }
    if (type.requiresAttachment && input.attachments.length === 0) {
      issues.push({ code: 'ATTACHMENT_REQUIRED', message: `${type.name} needs a supporting document` });
    }
    if (!scope.isHr) {
      if (type.minNoticeDays > 0 && diffDays(today, input.startDate) < type.minNoticeDays) {
        issues.push({ code: 'NOTICE_TOO_SHORT', message: `${type.name} needs at least ${type.minNoticeDays} day(s) notice` });
      }
      if (diffDays(input.startDate, today) > context.settings.backdateLimitDays) {
        issues.push({
          code: 'DATE_TOO_OLD',
          message: `Leave can only be filed up to ${context.settings.backdateLimitDays} day(s) in the past`,
        });
      }
    }

    const holidays = new Set(await this.ledger.config.holidayDates(tx, scope.workspaceId, input.startDate, input.endDate));
    const count = countLeaveDays({
      startDate: input.startDate,
      endDate: input.endDate,
      dayPart: input.dayPart,
      weekendDays: context.settings.weekendDays,
      holidays,
      countWeekends: type.countWeekends,
      countHolidays: type.countHolidays,
    });
    const days = count.days;
    if (days === 0) issues.push({ code: 'NO_WORKING_DAYS', message: 'That range has no working days (weekends and holidays are skipped)' });
    if (type.maxConsecutiveDays !== null && days > type.maxConsecutiveDays) {
      issues.push({ code: 'TOO_MANY_DAYS', message: `${type.name} allows at most ${type.maxConsecutiveDays} day(s) at a time` });
    }

    const clash = await this.requests.overlapping(tx, employee.id, input.startDate, input.endDate, input.dayPart);
    if (clash !== null) {
      issues.push({
        code: 'LEAVE_OVERLAP',
        message: `Overlaps an existing ${clash.status} request (${describeRange({ ...clash, dayPart: 'full' })})`,
        conflict: true,
      });
    }

    let lopDays = 0;
    let available: number | null = null;
    if (!type.isPaid) {
      lopDays = days;
    } else {
      const row = ensure
        ? await this.ledger.ensure(tx, context, employee, type, year)
        : await this.ledger.balances.find(tx, employee.id, type.id, year);
      available = row?.available ?? this.ledger.initial(context, type, employee, year);
      if (days > available + 1e-9) {
        if (type.lopOverflow) {
          lopDays = Math.min(days, Math.ceil((days - Math.max(available, 0)) * 2) / 2);
        } else {
          issues.push({
            code: 'INSUFFICIENT_BALANCE',
            message: `Not enough ${type.name} balance: ${round2(Math.max(available, 0))} available, ${days} requested`,
          });
        }
      }
    }
    return {
      year,
      days,
      lopDays,
      reserveDays: round2(days - lopDays),
      available,
      countedDates: count.countedDates,
      skippedWeekends: count.skippedWeekends,
      skippedHolidays: count.skippedHolidays,
      issues,
    };
  }
}
