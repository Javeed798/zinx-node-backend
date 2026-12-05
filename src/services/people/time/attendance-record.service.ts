import type { RecordsQuery } from '../../../dtos/people/time/attendance.schema.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { AttendanceQueryRepository } from '../../../repositories/people/time/attendance-query.repository.js';
import { AttendanceSettingsRepository } from '../../../repositories/people/time/attendance-settings.repository.js';
import { AttendanceRepository } from '../../../repositories/people/time/attendance.repository.js';
import type { Actor } from '../../../types/actor.js';
import { localDate, secondsBetween } from './time-clock.js';
import { ATTENDANCE_SLUG, type TimeAccess } from './time-access.js';

/** Read side of attendance: records, details, the live board and the manager dashboard. */
export class AttendanceRecordService {
  private readonly queries = new AttendanceQueryRepository();
  private readonly attendance = new AttendanceRepository();
  private readonly settings = new AttendanceSettingsRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: TimeAccess,
  ) {}

  async records(actor: Actor, workspaceId: string, query: RecordsQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const visible = await this.access.visibleIds(tx, scope);

      let employeeId = query.employeeId;
      if (employeeId === undefined && query.scope !== 'all') employeeId = this.access.access.requireSelf(scope);
      if (employeeId !== undefined) this.access.assertVisible(visible, employeeId);

      const found = await this.queries.listRecords(
        tx,
        workspaceId,
        {
          ids: visible,
          employeeId,
          from: query.from,
          to: query.to,
          status: query.status,
          departmentId: query.departmentId,
        },
        page,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async recordDetail(actor: Actor, workspaceId: string, recordId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const row = await this.queries.findRecordRow(tx, workspaceId, recordId);
      if (row === null) throw new NotFoundError('Attendance record', recordId);
      this.access.assertVisible(await this.access.visibleIds(tx, scope), row.employeeId);
      const sessions = await this.attendance.sessionsForRecord(tx, recordId);
      return { record: row, sessions };
    });
  }

  async sessionDetail(actor: Actor, workspaceId: string, sessionId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const session = await this.attendance.findSession(tx, workspaceId, sessionId);
      if (session === null) throw new NotFoundError('Session', sessionId);
      this.access.assertVisible(await this.access.visibleIds(tx, scope), session.employeeId);
      const employee = await this.access.employeeOrThrow(tx, scope, session.employeeId);
      const now = new Date();
      const breakSeconds = session.breaks.reduce(
        (sum, item) => sum + secondsBetween(item.startedAt, item.endedAt ?? now),
        0,
      );
      const durationSeconds = secondsBetween(session.startedAt, session.endedAt ?? now);
      return {
        session: {
          ...session,
          employeeName: employee.name,
          departmentName: employee.departmentName,
          totalBreakSeconds: breakSeconds,
          durationSeconds,
          workedSeconds: Math.max(0, durationSeconds - breakSeconds),
        },
      };
    });
  }

  /** Who is in right now: HR sees everyone, managers see their team. */
  async live(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      await this.access.requireManagerOrHr(tx, scope);
      const ids = scope.isHr ? null : await this.access.reportIds(tx, scope);
      const settings = await this.settings.get(tx, workspaceId);
      const now = new Date();
      const today = localDate(now, settings.timezone);

      const [open, finished, notIn] = await Promise.all([
        this.queries.live(tx, workspaceId, ids),
        this.queries.finishedOn(tx, workspaceId, ids, today),
        this.queries.notClockedIn(tx, workspaceId, ids, today),
      ]);
      const working = open.map((row) => {
        const onBreak = row.breakStartedAt !== null;
        const breakSeconds = row.completedBreakSeconds + (row.breakStartedAt ? secondsBetween(row.breakStartedAt, now) : 0);
        return {
          ...row,
          onBreak,
          elapsedSeconds: secondsBetween(row.startedAt, now),
          workedSeconds: Math.max(0, secondsBetween(row.startedAt, now) - breakSeconds),
        };
      });
      return {
        serverTime: now,
        workDate: today,
        summary: {
          clockedIn: working.filter((row) => !row.onBreak).length,
          onBreak: working.filter((row) => row.onBreak).length,
          finished: finished.length,
          notClockedIn: notIn.length,
        },
        sessions: working,
        finished,
        notClockedIn: notIn,
      };
    });
  }

  async managerDashboard(actor: Actor, workspaceId: string) {
    const live = await this.live(actor, workspaceId);
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const ids = scope.isHr ? null : await this.access.reportIds(tx, scope);
      const pending = await this.queries.pendingCounts(tx, workspaceId, ids);
      const corrections = await tx.query(
        `SELECT c.id,
                c.employee_id AS "employeeId",
                trim(e.first_name || ' ' || e.last_name) AS "employeeName",
                ARRAY(SELECT to_char(x, 'YYYY-MM-DD') FROM unnest(c.dates) AS x ORDER BY x) AS dates,
                to_char(c.start_time, 'HH24:MI') AS "startTime",
                to_char(c.end_time, 'HH24:MI') AS "endTime",
                c.reason,
                c.created_at AS "createdAt"
           FROM peo_attendance_corrections c
           JOIN peo_employees e ON e.id = c.employee_id
          WHERE c.workspace_id = $1 AND c.status = 'pending'
            AND ($2::uuid[] IS NULL OR c.employee_id = ANY($2::uuid[]))
          ORDER BY c.created_at DESC LIMIT 20`,
        [workspaceId, ids],
      );
      return {
        sessions: live.sessions,
        summary: live.summary,
        pendingCorrections: corrections,
        stats: {
          activeSessions: live.sessions.length,
          pendingCorrections: pending.corrections,
          pendingSwaps: pending.swaps,
          pendingTimesheets: pending.timesheets,
          pendingOvertime: pending.overtime,
          openAnomalies: pending.anomalies,
        },
      };
    });
  }
}
