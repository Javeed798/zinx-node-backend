import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import type { ContactListFilter } from '../dtos/crm-contact.schema.js';
import { CrmContactRecord } from '../persistence/crm-contact.record.js';
import { CrmImportJobRecord } from '../persistence/crm-import-job.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type ContactRow = {
  id: string;
  workspaceId: string;
  companyId: string | null;
  companyName: string | null;
  salutation: string | null;
  firstName: string;
  lastName: string;
  preferredName: string | null;
  email: string | null;
  secondaryEmail: string | null;
  phone: string | null;
  mobilePhone: string | null;
  fax: string | null;
  jobTitle: string | null;
  department: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  lifecycleStatus: string;
  leadSource: string | null;
  tags: string[];
  street: string | null;
  city: string | null;
  stateRegion: string | null;
  postalCode: string | null;
  countryCode: string | null;
  linkedinUrl: string | null;
  twitterUrl: string | null;
  website: string | null;
  description: string | null;
  doNotEmail: boolean;
  doNotCall: boolean;
  emailOptIn: boolean;
  leadScore: number;
  lastContactedAt: string | null;
  nextFollowUpAt: string | null;
  timezone: string | null;
  language: string | null;
  birthday: string | null;
  avatarColor: string | null;
  middleName: string | null;
  status: string;
  leadSourceId: string | null;
  leadSourceName: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ContactListRow = {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  kind: string;
  filter: ContactListFilter | null;
  color: string | null;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
};

export type ContactStatsRow = {
  openDeals: number;
  wonDeals: number;
  openActivities: number;
  notesCount: number;
};

const CONTACT_SELECT = `
  SELECT c.id, c.workspace_id AS "workspaceId", c.company_id AS "companyId", co.name AS "companyName",
         c.salutation, c.first_name AS "firstName", c.middle_name AS "middleName", c.last_name AS "lastName",
         c.preferred_name AS "preferredName",
         c.email, c.secondary_email AS "secondaryEmail", c.phone, c.mobile_phone AS "mobilePhone", c.fax,
         c.job_title AS "jobTitle", c.department,
         c.owner_user_id AS "ownerUserId",
         trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
         c.lifecycle_status AS "lifecycleStatus", c.status,
         c.lead_source AS "leadSource", c.lead_source_id AS "leadSourceId", ls.name AS "leadSourceName",
         coalesce(c.tags, '{}') AS tags,
         c.street, c.city, c.state_region AS "stateRegion", c.postal_code AS "postalCode", c.country_code AS "countryCode",
         c.linkedin_url AS "linkedinUrl", c.twitter_url AS "twitterUrl", c.website, c.description,
         c.do_not_email AS "doNotEmail", c.do_not_call AS "doNotCall", c.email_opt_in AS "emailOptIn",
         c.lead_score AS "leadScore",
         c.last_contacted_at AS "lastContactedAt", c.next_follow_up_at AS "nextFollowUpAt",
         c.timezone, c.language, to_char(c.birthday, 'YYYY-MM-DD') AS birthday, c.avatar_color AS "avatarColor",
         c.archived_at AS "archivedAt", c.created_at AS "createdAt", c.updated_at AS "updatedAt"
    FROM crm_contacts c
    LEFT JOIN crm_companies co ON co.id = c.company_id
    LEFT JOIN crm_lead_sources ls ON ls.id = c.lead_source_id
    LEFT JOIN core_users u ON u.id = c.owner_user_id`;

const INSERT_COLS = `
  id, workspace_id, company_id, salutation, first_name, middle_name, last_name, preferred_name,
  email, secondary_email, phone, mobile_phone, fax, job_title, department,
  owner_user_id, lifecycle_status, status, lead_source, lead_source_id, tags,
  street, city, state_region, postal_code, country_code,
  linkedin_url, twitter_url, website, description,
  do_not_email, do_not_call, email_opt_in, lead_score,
  last_contacted_at, next_follow_up_at, timezone, language, birthday, avatar_color,
  created_by, updated_by`;

export type ContactListFilterInput = {
  q?: string;
  ownerUserId?: string | null;
  lifecycle?: string;
  archived?: boolean;
  sort?: 'updated' | 'created' | 'name' | 'score' | 'follow_up';
  leadSource?: string;
  department?: string;
  countryCode?: string;
  tag?: string;
  listId?: string;
  minScore?: number;
  hasEmail?: boolean;
  doNotEmail?: boolean;
  companyId?: string;
  lastActivity?: '7d' | '30d' | '90d' | 'stale';
  dynamicFilter?: ContactListFilter | null;
};

export class CrmContactRepository {
  private buildWhere(workspaceId: string, filter: ContactListFilterInput, params: unknown[]) {
    params.push(workspaceId);
    let where = `WHERE c.workspace_id = $${params.length} AND c.deleted_at IS NULL`;
    if (filter.archived) {
      where += ` AND c.archived_at IS NOT NULL`;
    } else {
      where += ` AND c.archived_at IS NULL`;
    }
    const df = filter.dynamicFilter;
    const lifecycle = filter.lifecycle ?? df?.lifecycle;
    if (lifecycle) {
      params.push(lifecycle);
      where += ` AND c.lifecycle_status = $${params.length}`;
    }
    const leadSource = filter.leadSource ?? df?.leadSource;
    if (leadSource) {
      params.push(leadSource);
      where += ` AND c.lead_source = $${params.length}`;
    }
    const department = filter.department ?? df?.department;
    if (department) {
      params.push(department);
      where += ` AND c.department = $${params.length}`;
    }
    const countryCode = filter.countryCode ?? df?.countryCode;
    if (countryCode) {
      params.push(countryCode);
      where += ` AND c.country_code = $${params.length}`;
    }
    const tag = filter.tag ?? df?.tag;
    if (tag) {
      params.push(tag);
      where += ` AND $${params.length} = ANY(c.tags)`;
    }
    const minScore = filter.minScore ?? df?.minScore;
    if (minScore !== undefined) {
      params.push(minScore);
      where += ` AND c.lead_score >= $${params.length}`;
    }
    if (filter.companyId) {
      params.push(filter.companyId);
      where += ` AND c.company_id = $${params.length}`;
    }
    if (filter.ownerUserId) {
      params.push(filter.ownerUserId);
      where += ` AND c.owner_user_id = $${params.length}`;
    }
    if (filter.lastActivity) {
      const activityExpr = `COALESCE(c.last_contacted_at, c.updated_at)`;
      switch (filter.lastActivity) {
        case '7d':
          where += ` AND ${activityExpr} >= now() - interval '7 days'`;
          break;
        case '30d':
          where += ` AND ${activityExpr} >= now() - interval '30 days'`;
          break;
        case '90d':
          where += ` AND ${activityExpr} >= now() - interval '90 days'`;
          break;
        case 'stale':
          where += ` AND ${activityExpr} < now() - interval '30 days'`;
          break;
      }
    }
    if (filter.hasEmail === true) {
      where += ` AND c.email IS NOT NULL AND c.email <> ''`;
    }
    if (filter.doNotEmail === true) {
      where += ` AND c.do_not_email = true`;
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND (
        c.first_name ILIKE $${params.length} OR c.last_name ILIKE $${params.length}
        OR c.preferred_name ILIKE $${params.length} OR c.email ILIKE $${params.length}
        OR c.phone ILIKE $${params.length} OR c.mobile_phone ILIKE $${params.length}
        OR co.name ILIKE $${params.length} OR c.job_title ILIKE $${params.length}
      )`;
    }
    if (filter.listId) {
      params.push(filter.listId);
      where += ` AND EXISTS (
        SELECT 1 FROM crm_contact_list_members m WHERE m.list_id = $${params.length} AND m.contact_id = c.id
      )`;
    }
    return where;
  }

  private orderBy(sort: ContactListFilterInput['sort']) {
    switch (sort) {
      case 'created':
        return 'c.created_at DESC';
      case 'name':
        return 'c.last_name ASC, c.first_name ASC';
      case 'score':
        return 'c.lead_score DESC, c.updated_at DESC';
      case 'follow_up':
        return 'c.next_follow_up_at ASC NULLS LAST, c.updated_at DESC';
      default:
        return 'c.updated_at DESC';
    }
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<ContactRow | null> {
    const rows = await sql.query<ContactRow>(
      `${CONTACT_SELECT} WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async findByEmail(sql: SqlExecutor, workspaceId: string, email: string): Promise<ContactRow | null> {
    const rows = await sql.query<ContactRow>(
      `${CONTACT_SELECT} WHERE c.workspace_id = $1 AND lower(c.email) = lower($2) AND c.deleted_at IS NULL AND c.archived_at IS NULL`,
      [workspaceId, email],
    );
    return rows[0] ?? null;
  }

  async list(sql: SqlExecutor, workspaceId: string, filter: ContactListFilterInput, limit: number, offset: number) {
    const params: unknown[] = [];
    const where = this.buildWhere(workspaceId, filter, params);
    const order = this.orderBy(filter.sort);
    const items = await sql.query<ContactRow>(
      `${CONTACT_SELECT} ${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM crm_contacts c LEFT JOIN crm_companies co ON co.id = c.company_id ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async summary(sql: SqlExecutor, workspaceId: string, ownerUserId?: string | null) {
    const params: unknown[] = [workspaceId];
    let extra = '';
    if (ownerUserId) {
      params.push(ownerUserId);
      extra = ` AND owner_user_id = $${params.length}`;
    }
    const rows = await sql.query<{
      total: string;
      leads: string;
      prospects: string;
      customers: string;
      partners: string;
      archived: string;
      withFollowUp: string;
      recentlyAdded: string;
    }>(
      `SELECT count(*) FILTER (WHERE archived_at IS NULL)::text AS total,
              count(*) FILTER (WHERE lifecycle_status = 'lead' AND archived_at IS NULL)::text AS leads,
              count(*) FILTER (WHERE lifecycle_status = 'prospect' AND archived_at IS NULL)::text AS prospects,
              count(*) FILTER (WHERE lifecycle_status = 'customer' AND archived_at IS NULL)::text AS customers,
              count(*) FILTER (WHERE lifecycle_status = 'partner' AND archived_at IS NULL)::text AS partners,
              count(*) FILTER (WHERE archived_at IS NOT NULL)::text AS archived,
              count(*) FILTER (WHERE next_follow_up_at IS NOT NULL AND next_follow_up_at <= now() + interval '7 days' AND archived_at IS NULL)::text AS "withFollowUp",
              count(*) FILTER (WHERE created_at >= now() - interval '30 days' AND archived_at IS NULL)::text AS "recentlyAdded"
         FROM crm_contacts WHERE workspace_id = $1 AND deleted_at IS NULL ${extra}`,
      params,
    );
    return rows[0];
  }

  async stats(sql: SqlExecutor, workspaceId: string, contactId: string): Promise<ContactStatsRow> {
    const rows = await sql.query<ContactStatsRow>(
      `SELECT
         (SELECT count(*)::int FROM crm_deals d WHERE d.workspace_id = $1 AND d.contact_id = $2 AND d.deleted_at IS NULL AND d.status = 'open') AS "openDeals",
         (SELECT count(*)::int FROM crm_deals d WHERE d.workspace_id = $1 AND d.contact_id = $2 AND d.deleted_at IS NULL AND d.status = 'won') AS "wonDeals",
         (SELECT count(*)::int FROM crm_activities a WHERE a.workspace_id = $1 AND a.contact_id = $2 AND a.deleted_at IS NULL AND a.status = 'open') AS "openActivities",
         (SELECT count(*)::int FROM crm_activities a WHERE a.workspace_id = $1 AND a.contact_id = $2 AND a.deleted_at IS NULL AND a.kind = 'note') AS "notesCount"`,
      [workspaceId, contactId],
    );
    return rows[0] ?? { openDeals: 0, wonDeals: 0, openActivities: 0, notesCount: 0 };
  }

  async findDuplicates(sql: SqlExecutor, workspaceId: string, q: string, limit: number) {
    const like = `%${q}%`;
    return sql.query<{ id: string; firstName: string; lastName: string; email: string | null; phone: string | null; matchReason: string }>(
      `SELECT DISTINCT ON (c.id) c.id, c.first_name AS "firstName", c.last_name AS "lastName", c.email, c.phone,
              CASE
                WHEN lower(c.email) = lower($2) THEN 'email'
                WHEN c.phone IS NOT NULL AND c.phone = $3 THEN 'phone'
                ELSE 'name'
              END AS "matchReason"
         FROM crm_contacts c
        WHERE c.workspace_id = $1 AND c.deleted_at IS NULL AND c.archived_at IS NULL
          AND (
            lower(c.email) = lower($2)
            OR (c.phone IS NOT NULL AND c.phone = $3)
            OR (c.first_name ILIKE $4 AND c.last_name ILIKE $5)
          )
        LIMIT ${limit}`,
      [workspaceId, q, q, like, like],
    );
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_contacts (${INSERT_COLS}) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
        $20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,
        $38,$39,$40,$41,$42
      )`,
      [
        row.id,
        row.workspaceId,
        row.companyId ?? null,
        row.salutation ?? null,
        row.firstName,
        row.middleName ?? null,
        row.lastName,
        row.preferredName ?? null,
        row.email ?? null,
        row.secondaryEmail ?? null,
        row.phone ?? null,
        row.mobilePhone ?? null,
        row.fax ?? null,
        row.jobTitle ?? null,
        row.department ?? null,
        row.ownerUserId ?? null,
        row.lifecycleStatus ?? 'lead',
        row.status ?? 'active',
        row.leadSource ?? null,
        row.leadSourceId ?? null,
        row.tags ?? [],
        row.street ?? null,
        row.city ?? null,
        row.stateRegion ?? null,
        row.postalCode ?? null,
        row.countryCode ?? null,
        row.linkedinUrl ?? null,
        row.twitterUrl ?? null,
        row.website ?? null,
        row.description ?? null,
        row.doNotEmail ?? false,
        row.doNotCall ?? false,
        row.emailOptIn ?? true,
        row.leadScore ?? 0,
        row.lastContactedAt ?? null,
        row.nextFollowUpAt ?? null,
        row.timezone ?? null,
        row.language ?? null,
        row.birthday ?? null,
        row.avatarColor ?? null,
        row.createdBy ?? null,
        row.updatedBy ?? null,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      companyId: 'company_id',
      salutation: 'salutation',
      firstName: 'first_name',
      middleName: 'middle_name',
      lastName: 'last_name',
      status: 'status',
      leadSourceId: 'lead_source_id',
      preferredName: 'preferred_name',
      email: 'email',
      secondaryEmail: 'secondary_email',
      phone: 'phone',
      mobilePhone: 'mobile_phone',
      fax: 'fax',
      jobTitle: 'job_title',
      department: 'department',
      ownerUserId: 'owner_user_id',
      lifecycleStatus: 'lifecycle_status',
      leadSource: 'lead_source',
      tags: 'tags',
      street: 'street',
      city: 'city',
      stateRegion: 'state_region',
      postalCode: 'postal_code',
      countryCode: 'country_code',
      linkedinUrl: 'linkedin_url',
      twitterUrl: 'twitter_url',
      website: 'website',
      description: 'description',
      doNotEmail: 'do_not_email',
      doNotCall: 'do_not_call',
      emailOptIn: 'email_opt_in',
      leadScore: 'lead_score',
      lastContactedAt: 'last_contacted_at',
      nextFollowUpAt: 'next_follow_up_at',
      timezone: 'timezone',
      language: 'language',
      birthday: 'birthday',
      avatarColor: 'avatar_color',
      archivedAt: 'archived_at',
      updatedBy: 'updated_by',
    };
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    for (const [key, col] of Object.entries(map)) {
      if (patch[key] !== undefined) {
        params.push(patch[key]);
        fields.push(`${col} = $${params.length}`);
      }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE crm_contacts SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async reassignRelations(sql: SqlExecutor, workspaceId: string, fromId: string, toId: string): Promise<void> {
    await sql.query(`UPDATE crm_deals SET contact_id = $3, updated_at = now() WHERE workspace_id = $1 AND contact_id = $2`, [
      workspaceId,
      fromId,
      toId,
    ]);
    await sql.query(`UPDATE crm_activities SET contact_id = $3, updated_at = now() WHERE workspace_id = $1 AND contact_id = $2`, [
      workspaceId,
      fromId,
      toId,
    ]);
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(`UPDATE crm_contacts SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`, [
      workspaceId,
      id,
    ]);
  }

  async count(sql: SqlExecutor, workspaceId: string): Promise<number> {
    // const rows = await sql.query<{ count: string }>(
    //   `SELECT count(*)::text AS count FROM crm_contacts WHERE workspace_id = $1 AND deleted_at IS NULL AND archived_at IS NULL`,
    //   [workspaceId],
    // );
    return orm().count(CrmContactRecord, {
      where: { workspaceId, deletedAt: IsNull(), archivedAt: IsNull() },
    });
  }

  async exportAll(sql: SqlExecutor, workspaceId: string, filter: ContactListFilterInput): Promise<ContactRow[]> {
    const params: unknown[] = [];
    const where = this.buildWhere(workspaceId, filter, params);
    return sql.query<ContactRow>(`${CONTACT_SELECT} ${where} ORDER BY c.updated_at DESC LIMIT 5000`, params);
  }

  async listFilterFacets(sql: SqlExecutor, workspaceId: string): Promise<{ tags: string[]; leadSources: string[] }> {
    const tagRows = await sql.query<{ tag: string }>(
      `SELECT DISTINCT trim(t.tag) AS tag
         FROM crm_contacts c, unnest(c.tags) AS t(tag)
        WHERE c.workspace_id = $1 AND c.deleted_at IS NULL AND c.archived_at IS NULL
          AND trim(t.tag) <> ''
        ORDER BY tag ASC
        LIMIT 200`,
      [workspaceId],
    );
    const sourceRows = await sql.query<{ leadSource: string }>(
      `SELECT DISTINCT c.lead_source AS "leadSource"
         FROM crm_contacts c
        WHERE c.workspace_id = $1 AND c.deleted_at IS NULL AND c.archived_at IS NULL
          AND c.lead_source IS NOT NULL AND trim(c.lead_source) <> ''
        ORDER BY c.lead_source ASC
        LIMIT 100`,
      [workspaceId],
    );
    return {
      tags: tagRows.map((r) => r.tag),
      leadSources: sourceRows.map((r) => r.leadSource),
    };
  }
}

export class CrmContactListRepository {
  async list(sql: SqlExecutor, workspaceId: string) {
    return sql.query<ContactListRow>(
      `SELECT l.id, l.workspace_id AS "workspaceId", l.name, l.description, l.kind, l.filter, l.color,
              (SELECT count(*)::int FROM crm_contact_list_members m WHERE m.list_id = l.id) AS "memberCount",
              l.created_at AS "createdAt", l.updated_at AS "updatedAt"
         FROM crm_contact_lists l
        WHERE l.workspace_id = $1 AND l.deleted_at IS NULL
        ORDER BY l.updated_at DESC`,
      [workspaceId],
    );
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<ContactListRow | null> {
    const rows = await sql.query<ContactListRow>(
      `SELECT l.id, l.workspace_id AS "workspaceId", l.name, l.description, l.kind, l.filter, l.color,
              (SELECT count(*)::int FROM crm_contact_list_members m WHERE m.list_id = l.id) AS "memberCount",
              l.created_at AS "createdAt", l.updated_at AS "updatedAt"
         FROM crm_contact_lists l
        WHERE l.workspace_id = $1 AND l.id = $2 AND l.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_contact_lists (id, workspace_id, name, description, kind, filter, color, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        row.id,
        row.workspaceId,
        row.name,
        row.description ?? null,
        row.kind ?? 'static',
        row.filter ? JSON.stringify(row.filter) : null,
        row.color ?? null,
        row.createdBy ?? null,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    if (patch.name !== undefined) {
      params.push(patch.name);
      fields.push(`name = $${params.length}`);
    }
    if (patch.description !== undefined) {
      params.push(patch.description);
      fields.push(`description = $${params.length}`);
    }
    if (patch.filter !== undefined) {
      params.push(patch.filter ? JSON.stringify(patch.filter) : null);
      fields.push(`filter = $${params.length}`);
    }
    if (patch.color !== undefined) {
      params.push(patch.color);
      fields.push(`color = $${params.length}`);
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE crm_contact_lists SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(`UPDATE crm_contact_lists SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`, [
      workspaceId,
      id,
    ]);
  }

  async setMembers(sql: SqlExecutor, listId: string, contactIds: string[]): Promise<void> {
    await sql.query(`DELETE FROM crm_contact_list_members WHERE list_id = $1`, [listId]);
    for (const contactId of contactIds) {
      await sql.query(`INSERT INTO crm_contact_list_members (list_id, contact_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [
        listId,
        contactId,
      ]);
    }
  }

  async addMembers(sql: SqlExecutor, listId: string, contactIds: string[]): Promise<void> {
    for (const contactId of contactIds) {
      await sql.query(`INSERT INTO crm_contact_list_members (list_id, contact_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [
        listId,
        contactId,
      ]);
    }
  }
}

export class CrmContactActivityRepository {
  async timeline(sql: SqlExecutor, workspaceId: string, contactId: string, limit: number) {
    return sql.query<{
      id: string;
      kind: string;
      title: string;
      description: string | null;
      status: string;
      dueAt: string | null;
      completedAt: string | null;
      createdAt: string;
      ownerName: string | null;
    }>(
      `SELECT a.id, a.kind, a.title, a.description, a.status,
              a.due_at AS "dueAt", a.completed_at AS "completedAt", a.created_at AS "createdAt",
              trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName"
         FROM crm_activities a
         LEFT JOIN core_users u ON u.id = a.owner_user_id
        WHERE a.workspace_id = $1 AND a.contact_id = $2 AND a.deleted_at IS NULL
        ORDER BY a.created_at DESC
        LIMIT ${limit}`,
      [workspaceId, contactId],
    );
  }

  async insertNote(sql: SqlExecutor, row: { id: string; workspaceId: string; contactId: string; ownerUserId: string; body: string }) {
    await sql.query(
      `INSERT INTO crm_activities (id, workspace_id, kind, title, description, status, owner_user_id, contact_id)
       VALUES ($1,$2,'note',$3,$4,'done',$5,$6)`,
      [row.id, row.workspaceId, 'Note', row.body, row.ownerUserId, row.contactId],
    );
  }
}

export class CrmImportJobRepository {
  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_import_jobs (id, workspace_id, entity, file_name, status, total_rows, success_rows, error_rows, errors, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        row.id,
        row.workspaceId,
        row.entity,
        row.fileName ?? null,
        row.status,
        row.totalRows ?? 0,
        row.successRows ?? 0,
        row.errorRows ?? 0,
        JSON.stringify(row.errors ?? []),
        row.createdBy ?? null,
      ],
    );
  }

  async list(sql: SqlExecutor, workspaceId: string, entity: string, limit: number) {
    // return sql.query<{
    //   id: string;
    //   fileName: string | null;
    //   status: string;
    //   totalRows: number;
    //   successRows: number;
    //   errorRows: number;
    //   createdAt: string;
    // }>(
    //   `SELECT id, file_name AS "fileName", status, total_rows AS "totalRows", success_rows AS "successRows",
    //           error_rows AS "errorRows", created_at AS "createdAt"
    //      FROM crm_import_jobs
    //     WHERE workspace_id = $1 AND entity = $2
    //     ORDER BY created_at DESC
    //     LIMIT ${limit}`,
    //   [workspaceId, entity],
    // );
    const rows = await orm().find(CrmImportJobRecord, {
      where: { workspaceId, entity },
      order: { createdAt: 'DESC' },
      take: limit,
    });
    return rows.map((row) => ({
      id: row.id,
      fileName: row.fileName,
      status: row.status,
      totalRows: row.totalRows,
      successRows: row.successRows,
      errorRows: row.errorRows,
      createdAt: row.createdAt,
    })) as unknown as {
      id: string;
      fileName: string | null;
      status: string;
      totalRows: number;
      successRows: number;
      errorRows: number;
      createdAt: string;
    }[];
  }
}
