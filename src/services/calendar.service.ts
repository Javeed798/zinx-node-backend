import { randomUUID } from 'node:crypto';

import type {
  CalendarRangeQuery,
  CreateCalendarEventBody,
  UpdateCalendarEventBody,
} from '../dtos/calendar.schema.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { DomainError } from '../errors/domain-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { CalendarRepository, type CalendarEventRow } from '../repositories/calendar.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import type { Actor } from '../types/actor.js';

const MAX_RANGE_DAYS = 93;

function diffDays(from: string, to: string) {
  const a = new Date(`${from}T00:00:00Z`).getTime();
  const b = new Date(`${to}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86_400_000);
}

export class CalendarService {
  private readonly events = new CalendarRepository();
  private readonly projects = new ProjectRepository();

  constructor(private readonly sql: UnitOfWork) {}

  async feed(actor: Actor, workspaceId: string, query: CalendarRangeQuery) {
    if (query.to < query.from) throw new DomainError('INVALID_RANGE', 'The end date is before the start date');
    if (diffDays(query.from, query.to) > MAX_RANGE_DAYS) {
      throw new DomainError('RANGE_TOO_LONG', 'Pick a range of at most three months');
    }
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const events = await this.events.listInRange(tx, workspaceId, query.from, query.to, actor.userId);
      return {
        from: query.from,
        to: query.to,
        events,
      };
    });
  }

  async get(actor: Actor, workspaceId: string, eventId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const row = await this.requireVisible(tx, workspaceId, eventId, actor.userId);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateCalendarEventBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (body.projectId) {
        await this.requireProject(tx, actor, workspaceId, body.projectId);
      }
      await this.assertAttendees(tx, actor, workspaceId, body.attendeeUserIds ?? []);
      const attendees = [...new Set([...(body.attendeeUserIds ?? []), actor.userId])];
      await this.events.insert(tx, {
        id,
        workspaceId,
        title: body.title,
        description: body.description ?? null,
        eventType: body.eventType ?? 'meeting',
        startsAt: body.startsAt,
        endsAt: body.endsAt,
        allDay: body.allDay ?? false,
        location: body.location ?? null,
        meetingUrl: body.meetingUrl ?? null,
        organizerUserId: actor.userId,
        visibility: body.visibility ?? 'workspace',
        projectId: body.projectId ?? null,
        attendeeUserIds: attendees,
        createdBy: actor.userId,
      });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, eventId: string, body: UpdateCalendarEventBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.requireVisible(tx, workspaceId, eventId, actor.userId);
      this.requireEdit(actor, existing);
      if (body.projectId) {
        await this.requireProject(tx, actor, workspaceId, body.projectId);
      }
      const patch: Record<string, unknown> = { ...body };
      if (body.attendeeUserIds) {
        await this.assertAttendees(tx, actor, workspaceId, body.attendeeUserIds);
        patch.attendeeUserIds = [...new Set(body.attendeeUserIds)];
      }
      await this.events.update(tx, workspaceId, eventId, patch);
    });
    return this.get(actor, workspaceId, eventId);
  }

  async cancel(actor: Actor, workspaceId: string, eventId: string) {
    return this.update(actor, workspaceId, eventId, { status: 'cancelled' });
  }

  async remove(actor: Actor, workspaceId: string, eventId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.requireVisible(tx, workspaceId, eventId, actor.userId);
      this.requireEdit(actor, existing);
      await this.events.softDelete(tx, workspaceId, eventId);
    });
  }

  private requireEdit(actor: Actor, row: CalendarEventRow) {
    if (actor.isOrgAdmin) return;
    if (row.organizerUserId !== actor.userId && row.createdBy !== actor.userId) {
      throw new AuthorizationError('FORBIDDEN', 'Only the organizer can change this event');
    }
  }

  private async requireVisible(
    tx: SqlExecutor,
    workspaceId: string,
    eventId: string,
    viewerUserId: string,
  ): Promise<CalendarEventRow> {
    const row = await this.events.find(tx, workspaceId, eventId);
    if (row === null) throw new NotFoundError('CalendarEvent', eventId);
    if (
      row.visibility === 'private' &&
      row.organizerUserId !== viewerUserId &&
      row.createdBy !== viewerUserId &&
      !row.attendeeUserIds.includes(viewerUserId)
    ) {
      throw new NotFoundError('CalendarEvent', eventId);
    }
    return row;
  }

  private async assertAttendees(tx: SqlExecutor, actor: Actor, workspaceId: string, userIds: readonly string[]) {
    const others = [...new Set(userIds)].filter((id) => id !== actor.userId);
    if (others.length === 0) return;
    const rows = await tx.query<{ userId: string }>(
      `SELECT user_id AS "userId" FROM core_members
        WHERE workspace_id = $1 AND user_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [workspaceId, others],
    );
    if (rows.length !== others.length) {
      throw new DomainError('ATTENDEE_NOT_MEMBER', 'Every attendee has to be a member of this workspace');
    }
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    if (!row.sameOrganization) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !actor.isOrgAdmin) throw new NotFoundError('Workspace', workspaceId);
  }

  private async requireProject(tx: SqlExecutor, actor: Actor, workspaceId: string, projectId: string) {
    const project = await this.projects.findInWorkspace(tx, workspaceId, projectId);
    if (project === null) throw new NotFoundError('Project', projectId);
    const access = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    const privileged = actor.isOrgAdmin || access.memberRole === 'admin';
    if (!privileged && !(await this.projects.canOpenProject(tx, projectId, actor.userId))) {
      throw new NotFoundError('Project', projectId);
    }
  }
}
