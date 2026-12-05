import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type CalendarEventRow = {
  id: string;
  workspaceId: string;
  title: string;
  description: string | null;
  eventType: string;
  startsAt: string;
  endsAt: string;
  allDay: boolean;
  location: string | null;
  meetingUrl: string | null;
  organizerUserId: string;
  organizerName: string;
  visibility: string;
  projectId: string | null;
  projectName: string | null;
  attendeeUserIds: string[];
  status: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const SELECT = `
  SELECT e.id,
         e.workspace_id AS "workspaceId",
         e.title,
         e.description,
         e.event_type AS "eventType",
         e.starts_at AS "startsAt",
         e.ends_at AS "endsAt",
         e.all_day AS "allDay",
         e.location,
         e.meeting_url AS "meetingUrl",
         e.organizer_user_id AS "organizerUserId",
         trim(u.first_name || ' ' || u.last_name) AS "organizerName",
         e.visibility,
         e.project_id AS "projectId",
         p.name AS "projectName",
         e.attendee_user_ids AS "attendeeUserIds",
         e.status,
         e.created_by AS "createdBy",
         e.created_at AS "createdAt",
         e.updated_at AS "updatedAt"
    FROM wrk_calendar_events e
    JOIN core_users u ON u.id = e.organizer_user_id
    LEFT JOIN prj_projects p ON p.id = e.project_id AND p.deleted_at IS NULL`;

export class CalendarRepository {
  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<CalendarEventRow | null> {
    const rows = await sql.query<CalendarEventRow>(
      `${SELECT} WHERE e.workspace_id = $1 AND e.id = $2 AND e.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async listInRange(
    sql: SqlExecutor,
    workspaceId: string,
    fromIso: string,
    toIso: string,
    viewerUserId: string,
  ): Promise<CalendarEventRow[]> {
    const from = `${fromIso}T00:00:00.000Z`;
    const to = `${toIso}T23:59:59.999Z`;
    return sql.query<CalendarEventRow>(
      `${SELECT}
        WHERE e.workspace_id = $1
          AND e.deleted_at IS NULL
          AND e.status = 'confirmed'
          AND e.starts_at <= $3::timestamptz
          AND e.ends_at >= $2::timestamptz
          AND (
            e.visibility = 'workspace'
            OR e.organizer_user_id = $4
            OR e.created_by = $4
            OR $4 = ANY(e.attendee_user_ids)
          )
        ORDER BY e.starts_at ASC`,
      [workspaceId, from, to, viewerUserId],
    );
  }

  async insert(
    sql: SqlExecutor,
    row: {
      id: string;
      workspaceId: string;
      title: string;
      description: string | null;
      eventType: string;
      startsAt: string;
      endsAt: string;
      allDay: boolean;
      location: string | null;
      meetingUrl: string | null;
      organizerUserId: string;
      visibility: string;
      projectId: string | null;
      attendeeUserIds: string[];
      createdBy: string;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO wrk_calendar_events (
         id, workspace_id, title, description, event_type, starts_at, ends_at, all_day,
         location, meeting_url, organizer_user_id, visibility, project_id, attendee_user_ids, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        row.id,
        row.workspaceId,
        row.title,
        row.description,
        row.eventType,
        row.startsAt,
        row.endsAt,
        row.allDay,
        row.location,
        row.meetingUrl,
        row.organizerUserId,
        row.visibility,
        row.projectId,
        row.attendeeUserIds,
        row.createdBy,
      ],
    );
  }

  async update(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    const map: Record<string, string> = {
      title: 'title',
      description: 'description',
      eventType: 'event_type',
      startsAt: 'starts_at',
      endsAt: 'ends_at',
      allDay: 'all_day',
      location: 'location',
      meetingUrl: 'meeting_url',
      visibility: 'visibility',
      projectId: 'project_id',
      attendeeUserIds: 'attendee_user_ids',
      status: 'status',
    };
    for (const [key, column] of Object.entries(map)) {
      if (patch[key] !== undefined) {
        params.push(patch[key]);
        fields.push(`${column} = $${params.length}`);
      }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE wrk_calendar_events SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE wrk_calendar_events SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
  }
}
