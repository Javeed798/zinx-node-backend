import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type SearchKind = 'project' | 'task' | 'doc' | 'sheet' | 'event' | 'contact' | 'company' | 'deal' | 'person';

export type SearchHit = {
  kind: SearchKind;
  id: string;
  parentId: string | null;
  title: string;
  detail: string | null;
  color: string | null;
  rank: number;
};

const PER_KIND = 6;

const fullName = (alias: string) =>
  `NULLIF(trim(coalesce(${alias}.first_name, '') || ' ' || coalesce(${alias}.last_name, '')), '')`;

const rank = (column: string, term = '$4') =>
  `CASE WHEN lower(${column}) = lower(${term}) THEN 0 WHEN ${column} ILIKE ${term} || '%' THEN 1 ELSE 2 END`;

export class WorkspaceSearchRepository {
  async search(
    sql: SqlExecutor,
    workspaceId: string,
    userId: string,
    seeAll: boolean,
    term: string,
  ): Promise<SearchHit[]> {
    const pattern = `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    const work = await sql.query<SearchHit>(
      `WITH vp AS (
         SELECT p.*
           FROM prj_projects p
          WHERE p.workspace_id = $1
            AND p.deleted_at IS NULL
            AND (
              $3::boolean
              OR EXISTS (
                SELECT 1 FROM prj_members m WHERE m.project_id = p.id AND m.user_id = $2
                UNION ALL
                SELECT 1 FROM wrk_team_projects tp
                  JOIN wrk_team_members tm ON tm.team_id = tp.team_id
                 WHERE tp.project_id = p.id AND tm.user_id = $2
              )
            )
       )
       (SELECT 'project' AS kind, vp.id, NULL::uuid AS "parentId", vp.name AS title,
               vp.code || ' · ' || st.name AS detail, vp.color, ${rank('vp.name')} AS rank
          FROM vp JOIN cfg_options st ON st.id = vp.status_id
         WHERE vp.name ILIKE $5 OR vp.code ILIKE $5
         ORDER BY rank, vp.name LIMIT ${PER_KIND})
       UNION ALL
       (SELECT 'task', t.id, t.project_id, t.name,
               vp.name || ' · ' || st.name, st.color, ${rank('t.name')}
          FROM prj_tasks t
          JOIN vp ON vp.id = t.project_id
          JOIN cfg_options st ON st.id = t.status_id
         WHERE t.deleted_at IS NULL AND t.name ILIKE $5
         ORDER BY ${rank('t.name')}, (st.code IN ('completed', 'archived')), t.updated_at DESC LIMIT ${PER_KIND})
       UNION ALL
       (SELECT 'doc', d.id, NULL, d.name, d.summary, NULL, ${rank('d.name')}
          FROM doc_documents d
         WHERE d.workspace_id = $1 AND d.deleted_at IS NULL
           AND (d.name ILIKE $5 OR d.summary ILIKE $5)
         ORDER BY ${rank('d.name')}, d.updated_at DESC LIMIT ${PER_KIND})
       UNION ALL
       (SELECT 'sheet', b.id, NULL, b.name, b.sheet_count::text || ' sheets', NULL, ${rank('b.name')}
          FROM sheet_books b
         WHERE b.workspace_id = $1 AND b.deleted_at IS NULL
           AND b.name ILIKE $5
         ORDER BY ${rank('b.name')}, b.updated_at DESC LIMIT ${PER_KIND})
       UNION ALL
       (SELECT 'event', e.id, NULL, e.title, to_char(e.starts_at, 'Dy DD Mon · HH24:MI'), NULL, ${rank('e.title')}
          FROM wrk_calendar_events e
         WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status = 'confirmed'
           AND (e.visibility = 'workspace' OR e.organizer_user_id = $2 OR $2 = ANY (e.attendee_user_ids))
           AND e.title ILIKE $5
         ORDER BY ${rank('e.title')}, abs(extract(epoch FROM e.starts_at - now())) LIMIT ${PER_KIND})`,
      [workspaceId, userId, seeAll, term, pattern],
    );
    if (!seeAll) return work;

    const company = await sql.query<SearchHit>(
      `(SELECT 'contact' AS kind, c.id, NULL::uuid AS "parentId", ${fullName('c')} AS title,
               concat_ws(' · ', c.job_title, c.email) AS detail, NULL AS color,
               ${rank(fullName('c'), '$2')} AS rank
          FROM crm_contacts c
         WHERE c.workspace_id = $1 AND c.deleted_at IS NULL AND c.archived_at IS NULL
           AND (${fullName('c')} ILIKE $3 OR c.email ILIKE $3)
         ORDER BY rank LIMIT ${PER_KIND})
       UNION ALL
       (SELECT 'company', co.id, NULL, co.name, co.lifecycle_status, NULL, ${rank('co.name', '$2')}
          FROM crm_companies co
         WHERE co.workspace_id = $1 AND co.deleted_at IS NULL AND co.archived_at IS NULL
           AND (co.name ILIKE $3 OR co.legal_name ILIKE $3)
         ORDER BY ${rank('co.name', '$2')}, co.name LIMIT ${PER_KIND})
       UNION ALL
       (SELECT 'deal', d.id, NULL, d.name, d.status || ' · ' || coalesce(d.amount, 0)::text, NULL, ${rank('d.name', '$2')}
          FROM crm_deals d
         WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.archived_at IS NULL
           AND d.name ILIKE $3
         ORDER BY ${rank('d.name', '$2')}, (d.status <> 'open'), d.name LIMIT ${PER_KIND})
       UNION ALL
       (SELECT 'person', e.id, NULL, ${fullName('e')}, concat_ws(' · ', e.job_title, e.employee_code), NULL,
               ${rank(fullName('e'), '$2')}
          FROM peo_employees e
         WHERE e.workspace_id = $1 AND e.deleted_at IS NULL
           AND (${fullName('e')} ILIKE $3 OR e.email ILIKE $3 OR e.employee_code ILIKE $3)
         ORDER BY ${rank(fullName('e'), '$2')} LIMIT ${PER_KIND})`,
      [workspaceId, term, pattern],
    );
    return [...work, ...company];
  }
}
