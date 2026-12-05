import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import { CrmCompanyRecord } from '../persistence/crm-company.record.js';
import { CrmPipelineRecord } from '../persistence/crm-pipeline.record.js';
import { CrmPipelineStageRecord } from '../persistence/crm-pipeline-stage.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type LeadRow = {
  id: string;
  workspaceId: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  companyName: string | null;
  companyId: string | null;
  jobTitle: string | null;
  source: string | null;
  campaign: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  status: string;
  score: number;
  notes: string | null;
  industry: string | null;
  nextFollowUpAt: string | null;
  convertedAt: string | null;
  convertedContactId: string | null;
  convertedCompanyId: string | null;
  convertedDealId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DealBoardRow = {
  id: string;
  name: string;
  stageId: string;
  amount: string;
  currency: string;
  probability: number;
  expectedCloseDate: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  priority: string;
  status: string;
  companyName: string | null;
};

export type StageRow = {
  id: string;
  pipelineId: string;
  name: string;
  sortOrder: number;
  probability: number;
  isWon: boolean;
  isLost: boolean;
};

const LEAD_SELECT = `
  SELECT l.id, l.workspace_id AS "workspaceId", l.first_name AS "firstName", l.last_name AS "lastName",
         l.email, l.phone, l.company_name AS "companyName", l.company_id AS "companyId",
         l.job_title AS "jobTitle", l.source, l.campaign, l.owner_user_id AS "ownerUserId",
         trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
         l.status, l.score, l.notes, l.industry,
         l.next_follow_up_at AS "nextFollowUpAt", l.converted_at AS "convertedAt",
         l.converted_contact_id AS "convertedContactId", l.converted_company_id AS "convertedCompanyId",
         l.converted_deal_id AS "convertedDealId",
         l.created_at AS "createdAt", l.updated_at AS "updatedAt"
    FROM crm_leads l
    LEFT JOIN core_users u ON u.id = l.owner_user_id`;

export class CrmLeadRepository {
  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<LeadRow | null> {
    const rows = await sql.query<LeadRow>(
      `${LEAD_SELECT} WHERE l.workspace_id = $1 AND l.id = $2 AND l.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: { q?: string; status?: string; ownerUserId?: string | null },
    limit: number,
    offset: number,
  ) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE l.workspace_id = $1 AND l.deleted_at IS NULL`;
    if (filter.status) {
      params.push(filter.status);
      where += ` AND l.status = $${params.length}`;
    }
    if (filter.ownerUserId) {
      params.push(filter.ownerUserId);
      where += ` AND l.owner_user_id = $${params.length}`;
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND (l.first_name ILIKE $${params.length} OR l.last_name ILIKE $${params.length} OR l.email ILIKE $${params.length} OR l.company_name ILIKE $${params.length})`;
    }
    const items = await sql.query<LeadRow>(
      `${LEAD_SELECT} ${where} ORDER BY l.updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(`SELECT count(*)::text AS count FROM crm_leads l ${where}`, params);
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_leads (
         id, workspace_id, first_name, last_name, email, phone, company_name, job_title,
         source, campaign, owner_user_id, status, score, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        row.id,
        row.workspaceId,
        row.firstName,
        row.lastName,
        row.email ?? null,
        row.phone ?? null,
        row.companyName ?? null,
        row.jobTitle ?? null,
        row.source ?? null,
        row.campaign ?? null,
        row.ownerUserId ?? null,
        row.status ?? 'new',
        row.score ?? 0,
        row.notes ?? null,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      firstName: 'first_name',
      lastName: 'last_name',
      email: 'email',
      phone: 'phone',
      companyName: 'company_name',
      jobTitle: 'job_title',
      source: 'source',
      campaign: 'campaign',
      ownerUserId: 'owner_user_id',
      status: 'status',
      score: 'score',
      notes: 'notes',
      convertedAt: 'converted_at',
      convertedContactId: 'converted_contact_id',
      convertedCompanyId: 'converted_company_id',
      convertedDealId: 'converted_deal_id',
      companyId: 'company_id',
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
    await sql.query(`UPDATE crm_leads SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`, params);
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(`UPDATE crm_leads SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`, [workspaceId, id]);
  }

  async overviewCounts(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{ total: string; qualified: string; converted: string }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE status = 'qualified')::text AS qualified,
              count(*) FILTER (WHERE status = 'converted')::text AS converted
         FROM crm_leads WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
    return rows[0] ?? { total: '0', qualified: '0', converted: '0' };
  }
}

export class CrmPipelineRepository {
  async findDefault(sql: SqlExecutor, workspaceId: string) {
    // const rows = await sql.query<{ id: string; name: string }>(
    //   `SELECT id, name FROM crm_pipelines WHERE workspace_id = $1 AND is_default = true AND deleted_at IS NULL LIMIT 1`,
    //   [workspaceId],
    // );
    const row = await orm().findOne(CrmPipelineRecord, {
      where: { workspaceId, isDefault: true, deletedAt: IsNull() },
    });
    return row === null ? null : { id: row.id, name: row.name };
  }

  async insertPipeline(sql: SqlExecutor, id: string, workspaceId: string, name: string, isDefault: boolean) {
    await sql.query(
      `INSERT INTO crm_pipelines (id, workspace_id, name, kind, is_default) VALUES ($1,$2,$3,'sales',$4)`,
      [id, workspaceId, name, isDefault],
    );
  }

  async insertStage(sql: SqlExecutor, row: { id: string; pipelineId: string; name: string; sortOrder: number; probability: number; isWon: boolean; isLost: boolean }) {
    await sql.query(
      `INSERT INTO crm_pipeline_stages (id, pipeline_id, name, sort_order, probability, is_won, is_lost)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [row.id, row.pipelineId, row.name, row.sortOrder, row.probability, row.isWon, row.isLost],
    );
  }

  async listStages(sql: SqlExecutor, pipelineId: string): Promise<StageRow[]> {
    // return sql.query<StageRow>(
    //   `SELECT id, pipeline_id AS "pipelineId", name, sort_order AS "sortOrder", probability,
    //           is_won AS "isWon", is_lost AS "isLost"
    //      FROM crm_pipeline_stages WHERE pipeline_id = $1 ORDER BY sort_order ASC`,
    //   [pipelineId],
    // );
    const rows = await orm().find(CrmPipelineStageRecord, {
      where: { pipelineId },
      order: { sortOrder: 'ASC' },
    });
    return rows.map((row) => ({
      id: row.id,
      pipelineId: row.pipelineId,
      name: row.name,
      sortOrder: row.sortOrder,
      probability: row.probability,
      isWon: row.isWon,
      isLost: row.isLost,
    }));
  }

  async findStageByName(sql: SqlExecutor, pipelineId: string, name: string): Promise<StageRow | null> {
    const rows = await sql.query<StageRow>(
      `SELECT id, pipeline_id AS "pipelineId", name, sort_order AS "sortOrder", probability,
              is_won AS "isWon", is_lost AS "isLost"
         FROM crm_pipeline_stages WHERE pipeline_id = $1 AND lower(name) = lower($2)`,
      [pipelineId, name],
    );
    return rows[0] ?? null;
  }

  async findStage(sql: SqlExecutor, pipelineId: string, stageId: string): Promise<StageRow | null> {
    // const rows = await sql.query<StageRow>(
    //   `SELECT id, pipeline_id AS "pipelineId", name, sort_order AS "sortOrder", probability,
    //           is_won AS "isWon", is_lost AS "isLost"
    //      FROM crm_pipeline_stages WHERE pipeline_id = $1 AND id = $2`,
    //   [pipelineId, stageId],
    // );
    const row = await orm().findOne(CrmPipelineStageRecord, {
      where: { pipelineId, id: stageId },
    });
    if (row === null) return null;
    return {
      id: row.id,
      pipelineId: row.pipelineId,
      name: row.name,
      sortOrder: row.sortOrder,
      probability: row.probability,
      isWon: row.isWon,
      isLost: row.isLost,
    };
  }

  async findStageInWorkspace(sql: SqlExecutor, workspaceId: string, stageId: string): Promise<StageRow | null> {
    const rows = await sql.query<StageRow>(
      `SELECT ps.id, ps.pipeline_id AS "pipelineId", ps.name, ps.sort_order AS "sortOrder", ps.probability,
              ps.is_won AS "isWon", ps.is_lost AS "isLost"
         FROM crm_pipeline_stages ps
         JOIN crm_pipelines p ON p.id = ps.pipeline_id AND p.workspace_id = $1 AND p.deleted_at IS NULL
        WHERE ps.id = $2`,
      [workspaceId, stageId],
    );
    return rows[0] ?? null;
  }

  async updateStageFields(
    sql: SqlExecutor,
    stageId: string,
    patch: { name?: string; probability?: number },
  ): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [stageId];
    if (patch.name !== undefined) {
      params.push(patch.name);
      fields.push(`name = $${params.length}`);
    }
    if (patch.probability !== undefined) {
      params.push(patch.probability);
      fields.push(`probability = $${params.length}`);
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(`UPDATE crm_pipeline_stages SET ${fields.join(', ')} WHERE id = $1`, params);
  }
}

export class CrmDealRepository {
  async find(sql: SqlExecutor, workspaceId: string, dealId: string) {
    const rows = await sql.query<{
      id: string;
      pipelineId: string;
      contactId: string | null;
      companyId: string | null;
      amount: string;
      currency: string;
      status: string;
    }>(
      `SELECT id, pipeline_id AS "pipelineId", contact_id AS "contactId", company_id AS "companyId",
              amount::text AS amount, currency, status
         FROM crm_deals WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, dealId],
    );
    return rows[0] ?? null;
  }

  async listByPipeline(sql: SqlExecutor, workspaceId: string, pipelineId: string): Promise<DealBoardRow[]> {
    return sql.query<DealBoardRow>(
      `SELECT d.id, d.name, d.stage_id AS "stageId", d.amount::text AS amount, d.currency,
              d.probability, to_char(d.expected_close_date, 'YYYY-MM-DD') AS "expectedCloseDate",
              d.owner_user_id AS "ownerUserId",
              trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
              d.priority, d.status, c.name AS "companyName"
         FROM crm_deals d
         LEFT JOIN core_users u ON u.id = d.owner_user_id
         LEFT JOIN crm_companies c ON c.id = d.company_id
        WHERE d.workspace_id = $1 AND d.pipeline_id = $2 AND d.deleted_at IS NULL
          AND d.status IN ('open', 'won', 'lost')
        ORDER BY d.updated_at DESC`,
      [workspaceId, pipelineId],
    );
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_deals (
         id, workspace_id, name, contact_id, company_id, pipeline_id, stage_id,
         amount, currency, probability, expected_close_date, owner_user_id, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'open')`,
      [
        row.id,
        row.workspaceId,
        row.name,
        row.contactId ?? null,
        row.companyId ?? null,
        row.pipelineId,
        row.stageId,
        row.amount ?? 0,
        row.currency ?? 'USD',
        row.probability ?? 0,
        row.expectedCloseDate ?? null,
        row.ownerUserId ?? null,
      ],
    );
  }

  async updateStage(
    sql: SqlExecutor,
    workspaceId: string,
    dealId: string,
    patch: { stageId: string; probability: number; status: string; closedAt?: string | null; lossReason?: string | null },
  ): Promise<void> {
    await sql.query(
      `UPDATE crm_deals SET stage_id = $3, probability = $4, status = $5, closed_at = $6, loss_reason = $7, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, dealId, patch.stageId, patch.probability, patch.status, patch.closedAt ?? null, patch.lossReason ?? null],
    );
  }

  async softDeleteDeal(sql: SqlExecutor, workspaceId: string, dealId: string): Promise<void> {
    await sql.query(
      `UPDATE crm_deals SET deleted_at = now(), updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, dealId],
    );
  }

  async overview(sql: SqlExecutor, workspaceId: string) {
    const rows = await sql.query<{
      openCount: string;
      openValue: string;
      wonCount: string;
      lostCount: string;
      wonValue: string;
    }>(
      `SELECT count(*) FILTER (WHERE status = 'open')::text AS "openCount",
              coalesce(sum(amount) FILTER (WHERE status = 'open'),0)::text AS "openValue",
              count(*) FILTER (WHERE status = 'won')::text AS "wonCount",
              count(*) FILTER (WHERE status = 'lost')::text AS "lostCount",
              coalesce(sum(amount) FILTER (WHERE status = 'won'),0)::text AS "wonValue"
         FROM crm_deals WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
    return rows[0] ?? { openCount: '0', openValue: '0', wonCount: '0', lostCount: '0', wonValue: '0' };
  }
}

export { CrmContactRepository } from './crm-contact.repository.js';

export type CompanyRow = {
  id: string;
  workspaceId: string;
  name: string;
  legalName: string | null;
  website: string | null;
  domain: string | null;
  email: string | null;
  description: string | null;
  industry: string | null;
  industryId: string | null;
  industryName: string | null;
  leadSourceId: string | null;
  leadSourceName: string | null;
  accountType: string | null;
  status: string;
  ownerUserId: string | null;
  ownerName: string | null;
  lifecycleStatus: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

const COMPANY_SELECT = `
  SELECT c.id, c.workspace_id AS "workspaceId", c.name, c.legal_name AS "legalName",
         c.website, c.domain, c.email, c.description,
         c.industry, c.industry_id AS "industryId", i.name AS "industryName",
         c.lead_source_id AS "leadSourceId", ls.name AS "leadSourceName",
         c.account_type AS "accountType", c.status,
         c.owner_user_id AS "ownerUserId",
         trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
         c.lifecycle_status AS "lifecycleStatus", c.archived_at AS "archivedAt",
         c.created_at AS "createdAt", c.updated_at AS "updatedAt"
    FROM crm_companies c
    LEFT JOIN crm_industries i ON i.id = c.industry_id
    LEFT JOIN crm_lead_sources ls ON ls.id = c.lead_source_id
    LEFT JOIN core_users u ON u.id = c.owner_user_id`;

export class CrmCompanyRepository {
  async find(sql: SqlExecutor, workspaceId: string, id: string): Promise<CompanyRow | null> {
    const rows = await sql.query<CompanyRow>(
      `${COMPANY_SELECT} WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: {
      q?: string;
      ownerUserId?: string | null;
      lifecycle?: string;
      accountType?: string;
      industryId?: string;
      archived?: boolean;
      sort?: 'updated' | 'created';
    },
    limit: number,
    offset: number,
  ) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE c.workspace_id = $1 AND c.deleted_at IS NULL`;
    if (filter.archived) {
      where += ` AND c.archived_at IS NOT NULL`;
    } else {
      where += ` AND c.archived_at IS NULL`;
    }
    if (filter.lifecycle) {
      params.push(filter.lifecycle);
      where += ` AND c.lifecycle_status = $${params.length}`;
    }
    if (filter.accountType) {
      params.push(filter.accountType);
      where += ` AND c.account_type = $${params.length}`;
    }
    if (filter.ownerUserId) {
      params.push(filter.ownerUserId);
      where += ` AND c.owner_user_id = $${params.length}`;
    }
    if (filter.industryId) {
      params.push(filter.industryId);
      where += ` AND c.industry_id = $${params.length}`;
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND (
        c.name ILIKE $${params.length} OR c.website ILIKE $${params.length}
        OR c.industry ILIKE $${params.length} OR i.name ILIKE $${params.length}
        OR c.legal_name ILIKE $${params.length} OR c.domain ILIKE $${params.length}
      )`;
    }
    const order = filter.sort === 'created' ? 'c.created_at DESC' : 'c.updated_at DESC';
    const items = await sql.query<CompanyRow>(
      `${COMPANY_SELECT} ${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM crm_companies c ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_companies (
        id, workspace_id, name, legal_name, website, domain, email, description,
        industry, industry_id, lead_source_id, account_type, status,
        owner_user_id, lifecycle_status, created_by, updated_by
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        row.id,
        row.workspaceId,
        row.name,
        row.legalName ?? null,
        row.website ?? null,
        row.domain ?? null,
        row.email ?? null,
        row.description ?? null,
        row.industry ?? null,
        row.industryId ?? null,
        row.leadSourceId ?? null,
        row.accountType ?? null,
        row.status ?? 'active',
        row.ownerUserId ?? null,
        row.lifecycleStatus ?? 'prospect',
        row.createdBy ?? null,
        row.updatedBy ?? null,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      name: 'name',
      legalName: 'legal_name',
      website: 'website',
      domain: 'domain',
      email: 'email',
      description: 'description',
      industry: 'industry',
      industryId: 'industry_id',
      leadSourceId: 'lead_source_id',
      accountType: 'account_type',
      status: 'status',
      ownerUserId: 'owner_user_id',
      lifecycleStatus: 'lifecycle_status',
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
      `UPDATE crm_companies SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(`UPDATE crm_companies SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`, [
      workspaceId,
      id,
    ]);
  }

  async count(sql: SqlExecutor, workspaceId: string): Promise<number> {
    // const rows = await sql.query<{ count: string }>(
    //   `SELECT count(*)::text AS count FROM crm_companies WHERE workspace_id = $1 AND deleted_at IS NULL AND archived_at IS NULL`,
    //   [workspaceId],
    // );
    return orm().count(CrmCompanyRecord, {
      where: { workspaceId, deletedAt: IsNull(), archivedAt: IsNull() },
    });
  }

  async findByName(sql: SqlExecutor, workspaceId: string, name: string): Promise<CompanyRow | null> {
    const rows = await sql.query<CompanyRow>(
      `${COMPANY_SELECT} WHERE c.workspace_id = $1 AND lower(c.name) = lower($2) AND c.deleted_at IS NULL AND c.archived_at IS NULL LIMIT 1`,
      [workspaceId, name.trim()],
    );
    return rows[0] ?? null;
  }
}
