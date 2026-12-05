import type { CalendarQuery, ExportQuery } from '../../dtos/people/leave.schema.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { DomainError } from '../../errors/domain-error.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { LeaveConfigRepository } from '../../repositories/people/leave-config.repository.js';
import { LeaveReportRepository } from '../../repositories/people/leave-report.repository.js';
import { LeaveRequestRepository } from '../../repositories/people/leave-request.repository.js';
import type { Actor } from '../../types/actor.js';
import { diffDays, eachDay, LeaveAccess, toCsv } from './leave-common.js';

/** Analytics, CSV export and the "who is out" calendar. */
export class LeaveReportService {
  private readonly reports = new LeaveReportRepository();
  private readonly requests = new LeaveRequestRepository();
  private readonly config = new LeaveConfigRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: LeaveAccess,
  ) {}

  /** HR sees the whole workspace; a manager sees their team. */
  async analytics(actor: Actor, workspaceId: string, year = new Date().getUTCFullYear()) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      if (!scope.isHr && !scope.isManager) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Analytics are limited to HR and managers');
      }
      return this.reports.analytics(tx, workspaceId, year, this.access.teamFilter(scope));
    });
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      if (!scope.isHr && !scope.isManager) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Export is limited to HR and managers');
      }
      const team = !scope.isHr || query.scope === 'team';
      if (team && scope.selfEmployeeId === null) return { rows: [], csv: toCsv(HEADERS, []) };
      const rows = await this.requests.exportRows(tx, workspaceId, {
        status: query.status,
        employeeId: query.employeeId,
        leaveTypeId: query.leaveTypeId,
        from: query.from,
        to: query.to,
        managerId: team ? (scope.selfEmployeeId ?? undefined) : undefined,
      });
      const csv = toCsv(
        HEADERS,
        rows.map((row) => [
          row.id,
          row.employee,
          row.email,
          row.department ?? '',
          row.leaveType,
          row.startDate,
          row.endDate,
          row.dayPart === 'full' ? 'Full day' : row.dayPart === 'first_half' ? 'Morning' : 'Afternoon',
          row.days,
          row.lopDays,
          row.status,
          row.reason ?? '',
          row.decidedBy ?? '',
          row.decidedAt,
          row.decisionNote ?? '',
          row.createdAt,
        ]),
      );
      return { rows, csv };
    });
  }

  /** Who is out, day by day, plus holidays. Leave type details are only shown to HR, the manager and the person. */
  async calendar(actor: Actor, workspaceId: string, query: CalendarQuery) {
    if (query.to < query.from) throw new DomainError('INVALID_RANGE', 'The end date is before the start date');
    if (diffDays(query.from, query.to) > 92) throw new DomainError('RANGE_TOO_LONG', 'Pick a range of at most three months');
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId);
      const [leaves, holidays, settings] = await Promise.all([
        this.requests.calendar(tx, workspaceId, {
          from: query.from,
          to: query.to,
          departmentId: query.departmentId,
          includePending: query.includePending && (scope.isHr || scope.isManager),
        }),
        this.config.holidaysBetween(tx, workspaceId, query.from, query.to),
        this.config.settings(tx, workspaceId),
      ]);
      const visible = leaves.map((leave) => {
        const detailed = this.access.canView(scope, { id: leave.employeeId, managerId: leave.managerId });
        return {
          ...leave,
          leaveTypeName: detailed ? leave.leaveTypeName : 'On leave',
          leaveTypeColor: detailed ? leave.leaveTypeColor : '#94a3b8',
          status: detailed ? leave.status : 'approved',
        };
      });
      const days = eachDay(query.from, query.to).map((date) => ({
        date,
        isWeekend: settings.weekendDays.includes(new Date(`${date}T00:00:00Z`).getUTCDay()),
        holidays: holidays.filter((holiday) => holiday.date === date),
        onLeave: visible.filter((leave) => leave.startDate <= date && leave.endDate >= date),
      }));
      return { from: query.from, to: query.to, weekendDays: settings.weekendDays, days, holidays };
    });
  }
}

const HEADERS = [
  'Leave ID',
  'Employee',
  'Email',
  'Department',
  'Leave Type',
  'Start Date',
  'End Date',
  'Day Part',
  'Days',
  'LOP Days',
  'Status',
  'Reason',
  'Decided By',
  'Decided At',
  'Decision Note',
  'Created At',
];
