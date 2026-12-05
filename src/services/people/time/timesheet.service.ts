import type {
  CreateEntryBody,
  ReviewBody,
  SheetListQuery,
  SubmitBody,
  TaskOptionsQuery,
  TimeReportQuery,
  UpdateEntryBody,
  WeekQuery,
} from '../../../dtos/people/time/timesheet.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { DomainError } from '../../../errors/domain-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { TimesheetRepository } from '../../../repositories/people/time/timesheet.repository.js';
import type { Actor } from '../../../types/actor.js';
import type { PeopleNotifier } from '../people-notifier.js';
import { addDays, weekStartOf } from './time-clock.js';
import { TIMESHEETS_SLUG, type TimeAccess } from './time-access.js';

function entryMinutes(body: { minutes?: number; hours?: number }): number {
  if (body.minutes !== undefined) return body.minutes;
  return Math.round((body.hours ?? 0) * 60);
}

/** Weekly timesheets: entries, submit and manager/HR approval. */
export class TimesheetService {
  private readonly sheets = new TimesheetRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: TimeAccess,
    private readonly notifier: PeopleNotifier,
  ) {}

  async week(actor: Actor, workspaceId: string, query: WeekQuery) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, TIMESHEETS_SLUG);
      const employee = await this.access.actingFor(tx, scope, query.employeeId);
      const weekStart = weekStartOf(query.weekStart ?? new Date().toISOString().slice(0, 10));
      const weekEnd = addDays(weekStart, 6);
      const sheetId = await this.sheets.ensureSheet(tx, workspaceId, employee.id, weekStart);
      const sheet = await this.sheets.findSheetById(tx, workspaceId, sheetId);
      const entries = await this.sheets.entriesFor(tx, [sheetId]);
      const attendance = await this.sheets.attendanceMinutes(tx, employee.id, weekStart, weekEnd);
      return { weekStart, weekEnd, sheet, entries, attendance };
    });
  }

  async list(actor: Actor, workspaceId: string, query: SheetListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, TIMESHEETS_SLUG);
      let ids: readonly string[] | null;
      if (query.view === 'review') {
        await this.access.requireManagerOrHr(tx, scope);
        ids = scope.isHr ? null : await this.access.reportIds(tx, scope);
      } else {
        ids = [this.access.access.requireSelf(scope)];
      }
      const narrowed = this.access.narrow(ids, query.employeeId);
      const found = await this.sheets.listSheets(
        tx,
        workspaceId,
        {
          ids: narrowed.ids,
          status: query.status,
          employeeId: narrowed.employeeId,
          from: query.from,
          to: query.to,
        },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, sheetId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, TIMESHEETS_SLUG);
      const sheet = await this.sheets.findSheetById(tx, workspaceId, sheetId);
      if (sheet === null) throw new NotFoundError('Timesheet', sheetId);
      this.access.assertVisible(await this.access.visibleIds(tx, scope), sheet.employeeId);
      const entries = await this.sheets.entriesFor(tx, [sheetId]);
      return { sheet, entries };
    });
  }

  async createEntry(actor: Actor, workspaceId: string, body: CreateEntryBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, TIMESHEETS_SLUG);
      const employee = await this.access.actingFor(tx, scope, body.employeeId);
      const minutes = entryMinutes(body);
      const weekStart = weekStartOf(body.date);
      const sheetId = await this.sheets.ensureSheet(tx, workspaceId, employee.id, weekStart);
      const sheet = await this.sheets.findSheetById(tx, workspaceId, sheetId);
      if (sheet === null || sheet.status !== 'draft') {
        throw new ConflictError('TIMESHEET_LOCKED', 'This week is already submitted or reviewed');
      }
      if (body.projectId && !(await this.sheets.projectExists(tx, workspaceId, body.projectId))) {
        throw new NotFoundError('Project', body.projectId);
      }
      if (body.taskId) {
        const task = await this.sheets.findTask(tx, workspaceId, body.taskId);
        if (task === null) throw new NotFoundError('Task', body.taskId);
      }
      const id = await this.sheets.insertEntry(tx, {
        workspaceId,
        timesheetId: sheetId,
        employeeId: employee.id,
        entryDate: body.date,
        minutes,
        description: body.description,
        projectId: body.projectId,
        taskId: body.taskId,
        taskName: body.taskName,
        billable: body.billable,
        hourlyRate: body.hourlyRate,
      });
      const entry = await this.sheets.findEntry(tx, workspaceId, id);
      return { entry };
    });
  }

  async updateEntry(actor: Actor, workspaceId: string, entryId: string, body: UpdateEntryBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, TIMESHEETS_SLUG);
      const existing = await this.sheets.findEntry(tx, workspaceId, entryId);
      if (existing === null) throw new NotFoundError('Timesheet entry', entryId);
      this.access.assertVisible(await this.access.visibleIds(tx, scope), existing.employeeId);
      const sheet = await this.sheets.findSheetById(tx, workspaceId, existing.timesheetId);
      if (sheet === null || sheet.status !== 'draft') {
        throw new ConflictError('TIMESHEET_LOCKED', 'This week is already submitted or reviewed');
      }
      const minutes = body.hours !== undefined ? Math.round(body.hours * 60) : body.minutes;
      await this.sheets.updateEntry(tx, entryId, {
        entryDate: body.date,
        minutes,
        description: body.description,
        projectId: body.projectId,
        taskId: body.taskId,
        taskName: body.taskName,
        billable: body.billable,
        hourlyRate: body.hourlyRate,
      });
      return { entry: await this.sheets.findEntry(tx, workspaceId, entryId) };
    });
  }

  async deleteEntry(actor: Actor, workspaceId: string, entryId: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, TIMESHEETS_SLUG);
      const existing = await this.sheets.findEntry(tx, workspaceId, entryId);
      if (existing === null) throw new NotFoundError('Timesheet entry', entryId);
      this.access.assertVisible(await this.access.visibleIds(tx, scope), existing.employeeId);
      const sheet = await this.sheets.findSheetById(tx, workspaceId, existing.timesheetId);
      if (sheet === null || sheet.status !== 'draft') {
        throw new ConflictError('TIMESHEET_LOCKED', 'This week is already submitted or reviewed');
      }
      await this.sheets.deleteEntry(tx, entryId);
    });
  }

  async submit(actor: Actor, workspaceId: string, body: SubmitBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, TIMESHEETS_SLUG);
      const employee = await this.access.actingFor(tx, scope, body.employeeId);
      const weekStart = weekStartOf(body.weekStart);
      const sheetId = await this.sheets.ensureSheet(tx, workspaceId, employee.id, weekStart);
      const sheet = await this.sheets.findSheetById(tx, workspaceId, sheetId);
      if (sheet === null) throw new NotFoundError('Timesheet', sheetId);
      if (sheet.status !== 'draft') throw new ConflictError('TIMESHEET_NOT_DRAFT', 'This timesheet was already submitted');
      const entries = await this.sheets.entriesFor(tx, [sheetId]);
      if (entries.length === 0) throw new DomainError('TIMESHEET_EMPTY', 'Add at least one entry before submitting');
      if (body.notes !== undefined) await this.sheets.setNotes(tx, sheetId, body.notes);
      await this.sheets.setStatus(tx, sheetId, 'submitted', null, null);
      const reviewers = await this.access.reviewerUsers(tx, this.notifier, workspaceId, employee, TIMESHEETS_SLUG);
      await this.notifier.notifyMany(tx, reviewers, {
        workspaceId,
        kind: 'timesheet.submitted',
        title: 'Timesheet submitted',
        body: `${employee.name} submitted the week of ${weekStart}.`,
        actionUrl: this.access.url(scope, 'timesheets'),
        actorId: actor.userId,
      });
      return { sheet: await this.sheets.findSheetById(tx, workspaceId, sheetId) };
    });
  }

  async approve(actor: Actor, workspaceId: string, sheetId: string, body: ReviewBody) {
    return this.decide(actor, workspaceId, sheetId, 'approved', body.note ?? null);
  }

  async reject(actor: Actor, workspaceId: string, sheetId: string, body: ReviewBody) {
    return this.decide(actor, workspaceId, sheetId, 'rejected', body.note ?? null);
  }

  private async decide(actor: Actor, workspaceId: string, sheetId: string, status: 'approved' | 'rejected', note: string | null) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, TIMESHEETS_SLUG);
      const sheet = await this.sheets.findSheetById(tx, workspaceId, sheetId);
      if (sheet === null) throw new NotFoundError('Timesheet', sheetId);
      if (sheet.status !== 'submitted') throw new ConflictError('TIMESHEET_NOT_PENDING', 'Only submitted timesheets can be reviewed');
      const employee = await this.access.employeeOrThrow(tx, scope, sheet.employeeId);
      this.access.requireReviewer(scope, employee);
      await this.sheets.setStatus(tx, sheetId, status, actor.userId, note);
      if (employee.userId) {
        await this.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: `timesheet.${status}`,
          title: status === 'approved' ? 'Timesheet approved' : 'Timesheet rejected',
          body:
            status === 'approved'
              ? `Your week of ${sheet.weekStart} was approved.`
              : `Your week of ${sheet.weekStart} was rejected${note ? `: ${note}` : '.'}`,
          actionUrl: this.access.url(scope, 'timesheets'),
          actorId: actor.userId,
        });
      }
      return { sheet: await this.sheets.findSheetById(tx, workspaceId, sheetId) };
    });
  }

  async taskOptions(actor: Actor, workspaceId: string, query: TaskOptionsQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, TIMESHEETS_SLUG);
      const allTasks = query.all === 'true' && scope.isHr;
      const search = query.search ? `%${query.search}%` : null;
      const items = await this.sheets.taskOptions(tx, workspaceId, actor.userId, allTasks, search);
      return { items };
    });
  }

  async report(actor: Actor, workspaceId: string, query: TimeReportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, TIMESHEETS_SLUG);
      await this.access.requireManagerOrHr(tx, scope);
      const ids = scope.isHr ? null : await this.access.reportIds(tx, scope);
      const from = query.from ?? addDays(new Date().toISOString().slice(0, 10), -30);
      const to = query.to ?? new Date().toISOString().slice(0, 10);
      const items = await this.sheets.report(tx, workspaceId, ids, query.groupBy ?? 'employee', from, to, query.status ?? null);
      return { from, to, groupBy: query.groupBy ?? 'employee', items };
    });
  }
}
