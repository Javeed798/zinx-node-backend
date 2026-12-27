import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import { refreshQuoteTotals } from '../deal-desk/quote-totals.js';
import { CrmCampaignRecord } from '../persistence/crm-campaign.record.js';
import { CrmInvoiceRecord } from '../persistence/crm-invoice.record.js';
import { CrmLeadAssignmentRuleRecord } from '../persistence/crm-lead-assignment-rule.record.js';
import { CrmLeadFormRecord } from '../persistence/crm-lead-form.record.js';
import { CrmQuoteRecord } from '../persistence/crm-quote.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type DealListRow = {
  id: string;
  name: string;
  stageId: string;
  stageName: string;
  pipelineId: string;
  amount: string;
  currency: string;
  probability: number;
  status: string;
  lossReason: string | null;
  expectedCloseDate: string | null;
  closedAt: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  companyName: string | null;
  contactName: string | null;
  contactId: string | null;
  companyId: string | null;
  onboardingProjectId: string | null;
  description: string | null;
  forecastCategory: string;
  nextStep: string | null;
  stageEnteredAt: string;
  updatedAt: string;
};

export type ActivityRow = {
  id: string;
  kind: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  dueAt: string | null;
  completedAt: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  contactId: string | null;
  companyId: string | null;
  leadId: string | null;
  dealId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ProductRow = {
  id: string;
  name: string;
  sku: string | null;
  description: string | null;
  unitPrice: string;
  currency: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
};

export type QuoteRow = {
  id: string;
  name: string;
  status: string;
  subtotal: string;
  currency: string;
  validUntil: string | null;
  dealId: string | null;
  dealName: string | null;
  contactId: string | null;
  companyId: string | null;
  ownerName: string | null;
  createdAt: string;
  updatedAt: string;
};

export type QuoteLineRow = {
  id: string;
  productId: string | null;
  description: string;
  quantity: string;
  unitPrice: string;
  sortOrder: number;
};

export type LeadFormRow = {
  id: string;
  name: string;
  slug: string;
  publicToken: string;
  enabled: boolean;
  defaultSource: string | null;
  fields: Array<{ key: string; label: string; type: 'text' | 'textarea'; required: boolean }>;
  createdAt: string;
  updatedAt: string;
};

export type PipelineWithStagesRow = {
  pipelineId: string;
  pipelineName: string;
  isDefault: boolean;
  stages: {
    id: string;
    name: string;
    sortOrder: number;
    probability: number;
    isWon: boolean;
    isLost: boolean;
  }[];
};

const DEAL_LIST_SELECT = `
  SELECT d.id, d.name, d.stage_id AS "stageId", ps.name AS "stageName", d.pipeline_id AS "pipelineId",
         d.amount::text AS amount, d.currency, d.probability, d.status, d.loss_reason AS "lossReason",
         to_char(d.expected_close_date, 'YYYY-MM-DD') AS "expectedCloseDate",
         d.closed_at AS "closedAt", d.owner_user_id AS "ownerUserId",
         trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
         co.name AS "companyName",
         trim(coalesce(ct.first_name,'') || ' ' || coalesce(ct.last_name,'')) AS "contactName",
         d.contact_id AS "contactId", d.company_id AS "companyId",
         d.onboarding_project_id AS "onboardingProjectId", d.description,
         d.forecast_category AS "forecastCategory", d.next_step AS "nextStep",
         d.stage_entered_at AS "stageEnteredAt",
         d.archived_at AS "archivedAt",
         d.updated_at AS "updatedAt"
    FROM crm_deals d
    JOIN crm_pipeline_stages ps ON ps.id = d.stage_id
    LEFT JOIN core_users u ON u.id = d.owner_user_id
    LEFT JOIN crm_companies co ON co.id = d.company_id
    LEFT JOIN crm_contacts ct ON ct.id = d.contact_id`;

export class CrmDealListRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: {
      q?: string;
      status?: 'open' | 'won' | 'lost';
      ownerUserId?: string | null;
      archived?: boolean;
    },
    limit: number,
    offset: number,
  ) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE d.workspace_id = $1 AND d.deleted_at IS NULL`;
    if (filter.archived) {
      where += ` AND d.archived_at IS NOT NULL`;
    } else {
      where += ` AND d.archived_at IS NULL`;
    }
    if (filter.status) {
      params.push(filter.status);
      where += ` AND d.status = $${params.length}`;
    }
    if (filter.ownerUserId) {
      params.push(filter.ownerUserId);
      where += ` AND d.owner_user_id = $${params.length}`;
    }
    if (filter.q) {
      params.push(`%${filter.q}%`);
      where += ` AND (d.name ILIKE $${params.length} OR co.name ILIKE $${params.length})`;
    }
    const items = await sql.query<DealListRow>(
      `${DEAL_LIST_SELECT} ${where} ORDER BY d.updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM crm_deals d
       LEFT JOIN crm_companies co ON co.id = d.company_id
       ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async findDetail(sql: SqlExecutor, workspaceId: string, dealId: string) {
    const rows = await sql.query<DealListRow>(
      `${DEAL_LIST_SELECT} WHERE d.workspace_id = $1 AND d.id = $2 AND d.deleted_at IS NULL`,
      [workspaceId, dealId],
    );
    return rows[0] ?? null;
  }

  async listOnboardingQueue(sql: SqlExecutor, workspaceId: string, limit: number) {
    return sql.query<DealListRow>(
      `${DEAL_LIST_SELECT}
        WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.status = 'won'
          AND d.onboarding_project_id IS NULL
        ORDER BY d.closed_at DESC NULLS LAST, d.updated_at DESC
        LIMIT ${limit}`,
      [workspaceId],
    );
  }

  async updateDeal(sql: SqlExecutor, workspaceId: string, dealId: string, patch: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      name: 'name',
      amount: 'amount',
      currency: 'currency',
      expectedCloseDate: 'expected_close_date',
      description: 'description',
      ownerUserId: 'owner_user_id',
      onboardingProjectId: 'onboarding_project_id',
      archivedAt: 'archived_at',
      forecastCategory: 'forecast_category',
      nextStep: 'next_step',
    };
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, dealId];
    for (const [key, col] of Object.entries(map)) {
      if (patch[key] !== undefined) {
        params.push(patch[key]);
        fields.push(`${col} = $${params.length}`);
        if (key === 'expectedCloseDate') {
          const p = `$${params.length}::date`;
          fields.push(
            `close_date_pushes = close_date_pushes + CASE WHEN ${p} > expected_close_date THEN 1 ELSE 0 END`,
            `original_close_date = coalesce(original_close_date, expected_close_date, ${p})`,
          );
        }
      }
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE crm_deals SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }
}

export class CrmActivityRepository {
  async list(
    sql: SqlExecutor,
    workspaceId: string,
    filter: {
      kind?: string;
      status?: string;
      dueWindow?: 'overdue' | 'today' | 'upcoming';
      ownerUserId?: string | null;
      leadId?: string;
      dealId?: string;
      contactId?: string;
    },
    limit: number,
    offset: number,
  ) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE a.workspace_id = $1 AND a.deleted_at IS NULL`;
    if (filter.kind) {
      params.push(filter.kind);
      where += ` AND a.kind = $${params.length}`;
    }
    if (filter.status) {
      params.push(filter.status);
      where += ` AND a.status = $${params.length}`;
    }
    if (filter.dueWindow === 'overdue') {
      where += ` AND a.status = 'open' AND a.due_at IS NOT NULL AND a.due_at < now()`;
    } else if (filter.dueWindow === 'today') {
      where += ` AND a.status = 'open' AND a.due_at IS NOT NULL AND a.due_at::date = current_date`;
    } else if (filter.dueWindow === 'upcoming') {
      where += ` AND a.status = 'open' AND a.due_at IS NOT NULL AND a.due_at > now()`;
    }
    if (filter.ownerUserId) {
      params.push(filter.ownerUserId);
      where += ` AND a.owner_user_id = $${params.length}`;
    }
    if (filter.leadId) {
      params.push(filter.leadId);
      where += ` AND a.lead_id = $${params.length}`;
    }
    if (filter.dealId) {
      params.push(filter.dealId);
      where += ` AND a.deal_id = $${params.length}`;
    }
    if (filter.contactId) {
      params.push(filter.contactId);
      where += ` AND a.contact_id = $${params.length}`;
    }
    const items = await sql.query<ActivityRow>(
      `SELECT a.id, a.kind, a.title, a.description, a.status, a.priority,
              a.due_at AS "dueAt", a.completed_at AS "completedAt",
              a.owner_user_id AS "ownerUserId",
              trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
              a.contact_id AS "contactId", a.company_id AS "companyId",
              a.lead_id AS "leadId", a.deal_id AS "dealId",
              a.created_at AS "createdAt", a.updated_at AS "updatedAt"
         FROM crm_activities a
         LEFT JOIN core_users u ON u.id = a.owner_user_id
         ${where}
         ORDER BY coalesce(a.due_at, a.created_at) DESC
         LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM crm_activities a ${where}`,
      params,
    );
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_activities (
         id, workspace_id, kind, title, description, status, priority, due_at,
         owner_user_id, contact_id, company_id, lead_id, deal_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        row.id,
        row.workspaceId,
        row.kind,
        row.title,
        row.description ?? null,
        row.status ?? 'open',
        row.priority ?? 'normal',
        row.dueAt ?? null,
        row.ownerUserId ?? null,
        row.contactId ?? null,
        row.companyId ?? null,
        row.leadId ?? null,
        row.dealId ?? null,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      title: 'title',
      description: 'description',
      status: 'status',
      priority: 'priority',
      dueAt: 'due_at',
      completedAt: 'completed_at',
      ownerUserId: 'owner_user_id',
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
      `UPDATE crm_activities SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }
}

export class CrmProductRepository {
  async list(sql: SqlExecutor, workspaceId: string, q: string | undefined, limit: number, offset: number) {
    const params: unknown[] = [workspaceId];
    let where = `WHERE workspace_id = $1 AND deleted_at IS NULL AND active = true`;
    if (q) {
      params.push(`%${q}%`);
      where += ` AND (name ILIKE $${params.length} OR sku ILIKE $${params.length})`;
    }
    const items = await sql.query<ProductRow>(
      `SELECT id, name, sku, description, unit_price::text AS "unitPrice", currency, active,
              created_at AS "createdAt", updated_at AS "updatedAt"
         FROM crm_products ${where} ORDER BY name ASC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const totalRows = await sql.query<{ count: string }>(`SELECT count(*)::text AS count FROM crm_products ${where}`, params);
    return { items, total: Number(totalRows[0]?.count ?? 0) };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string) {
    const rows = await sql.query<ProductRow>(
      `SELECT id, name, sku, description, unit_price::text AS "unitPrice", currency, active,
              created_at AS "createdAt", updated_at AS "updatedAt"
         FROM crm_products WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_products (id, workspace_id, name, sku, description, unit_price, currency, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        row.id,
        row.workspaceId,
        row.name,
        row.sku ?? null,
        row.description ?? null,
        row.unitPrice ?? 0,
        row.currency ?? 'USD',
        row.active ?? true,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      name: 'name',
      sku: 'sku',
      description: 'description',
      unitPrice: 'unit_price',
      currency: 'currency',
      active: 'active',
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
    await sql.query(`UPDATE crm_products SET ${fields.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`, params);
  }
}

export class CrmQuoteRepository {
  async list(sql: SqlExecutor, workspaceId: string, limit: number, offset: number) {
    const items = await sql.query<QuoteRow>(
      `SELECT q.id, q.name, q.status, q.subtotal::text AS subtotal, q.currency,
              to_char(q.valid_until, 'YYYY-MM-DD') AS "validUntil",
              q.deal_id AS "dealId", d.name AS "dealName",
              q.contact_id AS "contactId", q.company_id AS "companyId",
              trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
              q.created_at AS "createdAt", q.updated_at AS "updatedAt"
         FROM crm_quotes q
         LEFT JOIN crm_deals d ON d.id = q.deal_id
         LEFT JOIN core_users u ON u.id = q.owner_user_id
        WHERE q.workspace_id = $1 AND q.deleted_at IS NULL
        ORDER BY q.updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
      [workspaceId],
    );
    // const totalRows = await sql.query<{ count: string }>(
    //   `SELECT count(*)::text AS count FROM crm_quotes WHERE workspace_id = $1 AND deleted_at IS NULL`,
    //   [workspaceId],
    // );
    const total = await orm().count(CrmQuoteRecord, {
      where: { workspaceId, deletedAt: IsNull() },
    });
    return { items, total };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string) {
    const rows = await sql.query<QuoteRow & { notes: string | null; ownerUserId: string | null }>(
      `SELECT q.id, q.name, q.status, q.subtotal::text AS subtotal, q.currency, q.notes,
              q.owner_user_id AS "ownerUserId",
              to_char(q.valid_until, 'YYYY-MM-DD') AS "validUntil",
              q.deal_id AS "dealId", d.name AS "dealName",
              q.contact_id AS "contactId", q.company_id AS "companyId",
              trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
              q.created_at AS "createdAt", q.updated_at AS "updatedAt"
         FROM crm_quotes q
         LEFT JOIN crm_deals d ON d.id = q.deal_id
         LEFT JOIN core_users u ON u.id = q.owner_user_id
        WHERE q.workspace_id = $1 AND q.id = $2 AND q.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async listLines(sql: SqlExecutor, quoteId: string) {
    return sql.query<QuoteLineRow>(
      `SELECT id, product_id AS "productId", description, quantity::text AS quantity,
              unit_price::text AS "unitPrice", sort_order AS "sortOrder"
         FROM crm_quote_lines WHERE quote_id = $1 ORDER BY sort_order ASC, created_at ASC`,
      [quoteId],
    );
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_quotes (
         id, workspace_id, deal_id, contact_id, company_id, name, status, subtotal, currency,
         valid_until, owner_user_id, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        row.id,
        row.workspaceId,
        row.dealId ?? null,
        row.contactId ?? null,
        row.companyId ?? null,
        row.name,
        row.status ?? 'draft',
        row.subtotal ?? 0,
        row.currency ?? 'USD',
        row.validUntil ?? null,
        row.ownerUserId ?? null,
        row.notes ?? null,
      ],
    );
  }

  async insertLine(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_quote_lines (id, quote_id, product_id, description, quantity, unit_price, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [row.id, row.quoteId, row.productId ?? null, row.description, row.quantity ?? 1, row.unitPrice ?? 0, row.sortOrder ?? 0],
    );
  }

  async updateSubtotal(sql: SqlExecutor, quoteId: string): Promise<void> {
    await refreshQuoteTotals(sql, quoteId);
  }

  async deleteLines(sql: SqlExecutor, quoteId: string): Promise<void> {
    await sql.query(`DELETE FROM crm_quote_lines WHERE quote_id = $1`, [quoteId]);
  }

  async updateFields(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const cols: string[] = [];
    const vals: unknown[] = [workspaceId, id];
    let i = 3;
    if (patch.name !== undefined) {
      cols.push(`name = $${i++}`);
      vals.push(patch.name);
    }
    if (patch.notes !== undefined) {
      cols.push(`notes = $${i++}`);
      vals.push(patch.notes);
    }
    if (patch.validUntil !== undefined) {
      cols.push(`valid_until = $${i++}`);
      vals.push(patch.validUntil);
    }
    if (cols.length === 0) return;
    cols.push('updated_at = now()');
    await sql.query(
      `UPDATE crm_quotes SET ${cols.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      vals,
    );
  }

  async updateStatus(sql: SqlExecutor, workspaceId: string, id: string, status: string): Promise<void> {
    await sql.query(
      `UPDATE crm_quotes SET status = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id, status],
    );
  }
}

export type CampaignRow = {
  id: string;
  name: string;
  channel: string;
  status: string;
  startsOn: string | null;
  endsOn: string | null;
  budget: string | null;
  currency: string;
  notes: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  createdAt: string;
  updatedAt: string;
};

export class CrmCampaignRepository {
  async list(sql: SqlExecutor, workspaceId: string, limit: number, offset: number) {
    const items = await sql.query<CampaignRow>(
      `SELECT c.id, c.name, c.channel, c.status,
              to_char(c.starts_on, 'YYYY-MM-DD') AS "startsOn",
              to_char(c.ends_on, 'YYYY-MM-DD') AS "endsOn",
              c.budget::text AS budget, c.currency, c.notes,
              c.owner_user_id AS "ownerUserId",
              trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
              c.created_at AS "createdAt", c.updated_at AS "updatedAt"
         FROM crm_campaigns c
         LEFT JOIN core_users u ON u.id = c.owner_user_id
        WHERE c.workspace_id = $1 AND c.deleted_at IS NULL
        ORDER BY c.updated_at DESC LIMIT ${limit} OFFSET ${offset}`,
      [workspaceId],
    );
    // const totalRows = await sql.query<{ count: string }>(
    //   `SELECT count(*)::text AS count FROM crm_campaigns WHERE workspace_id = $1 AND deleted_at IS NULL`,
    //   [workspaceId],
    // );
    const total = await orm().count(CrmCampaignRecord, {
      where: { workspaceId, deletedAt: IsNull() },
    });
    return { items, total };
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string) {
    const rows = await sql.query<CampaignRow>(
      `SELECT c.id, c.name, c.channel, c.status,
              to_char(c.starts_on, 'YYYY-MM-DD') AS "startsOn",
              to_char(c.ends_on, 'YYYY-MM-DD') AS "endsOn",
              c.budget::text AS budget, c.currency, c.notes,
              c.owner_user_id AS "ownerUserId",
              trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "ownerName",
              c.created_at AS "createdAt", c.updated_at AS "updatedAt"
         FROM crm_campaigns c
         LEFT JOIN core_users u ON u.id = c.owner_user_id
        WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL`,
      [workspaceId, id],
    );
    return rows[0] ?? null;
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_campaigns (
         id, workspace_id, name, channel, status, starts_on, ends_on, budget, currency, notes, owner_user_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        row.id,
        row.workspaceId,
        row.name,
        row.channel ?? 'email',
        row.status ?? 'draft',
        row.startsOn ?? null,
        row.endsOn ?? null,
        row.budget ?? null,
        row.currency ?? 'USD',
        row.notes ?? null,
        row.ownerUserId ?? null,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      name: 'name',
      channel: 'channel',
      status: 'status',
      startsOn: 'starts_on',
      endsOn: 'ends_on',
      budget: 'budget',
      currency: 'currency',
      notes: 'notes',
      ownerUserId: 'owner_user_id',
    };
    const sets: string[] = [];
    const vals: unknown[] = [workspaceId, id];
    let i = 3;
    for (const [key, col] of Object.entries(map)) {
      if (patch[key] !== undefined) {
        sets.push(`${col} = $${i++}`);
        vals.push(patch[key]);
      }
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE crm_campaigns SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      vals,
    );
  }
}

export type AssignmentRuleRow = {
  id: string;
  name: string;
  enabled: boolean;
  sortOrder: number;
  leadSourceId: string | null;
  matchSource: string | null;
  strategy: 'fixed' | 'round_robin';
  assignUserIds: string[];
  roundRobinCursor: number;
  createdAt: string;
  updatedAt: string;
};

export class CrmAssignmentRuleRepository {
  async list(sql: SqlExecutor, workspaceId: string) {
    // return sql.query<AssignmentRuleRow>(
    //   `SELECT id, name, enabled, sort_order AS "sortOrder",
    //           lead_source_id AS "leadSourceId", match_source AS "matchSource",
    //           strategy, assign_user_ids AS "assignUserIds", round_robin_cursor AS "roundRobinCursor",
    //           created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM crm_lead_assignment_rules
    //     WHERE workspace_id = $1 AND deleted_at IS NULL
    //     ORDER BY sort_order ASC, created_at ASC`,
    //   [workspaceId],
    // );
    const rows = await orm().find(CrmLeadAssignmentRuleRecord, {
      where: { workspaceId, deletedAt: IsNull() },
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    });
    return rows.map(
      (row) =>
        ({
          id: row.id,
          name: row.name,
          enabled: row.enabled,
          sortOrder: row.sortOrder,
          leadSourceId: row.leadSourceId,
          matchSource: row.matchSource,
          strategy: row.strategy,
          assignUserIds: row.assignUserIds,
          roundRobinCursor: row.roundRobinCursor,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        }) as unknown as AssignmentRuleRow,
    );
  }

  async find(sql: SqlExecutor, workspaceId: string, id: string) {
    const rows = await this.list(sql, workspaceId);
    return rows.find((r) => r.id === id) ?? null;
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_lead_assignment_rules (
         id, workspace_id, name, enabled, sort_order, lead_source_id, match_source,
         strategy, assign_user_ids, round_robin_cursor
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        row.id,
        row.workspaceId,
        row.name,
        row.enabled ?? true,
        row.sortOrder ?? 0,
        row.leadSourceId ?? null,
        row.matchSource ?? null,
        row.strategy ?? 'round_robin',
        row.assignUserIds ?? [],
        row.roundRobinCursor ?? 0,
      ],
    );
  }

  async update(sql: SqlExecutor, workspaceId: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const map: Record<string, string> = {
      name: 'name',
      enabled: 'enabled',
      sortOrder: 'sort_order',
      leadSourceId: 'lead_source_id',
      matchSource: 'match_source',
      strategy: 'strategy',
      assignUserIds: 'assign_user_ids',
      roundRobinCursor: 'round_robin_cursor',
    };
    const sets: string[] = [];
    const vals: unknown[] = [workspaceId, id];
    let i = 3;
    for (const [key, col] of Object.entries(map)) {
      if (patch[key] !== undefined) {
        sets.push(`${col} = $${i++}`);
        vals.push(patch[key]);
      }
    }
    if (sets.length === 0) return;
    sets.push('updated_at = now()');
    await sql.query(
      `UPDATE crm_lead_assignment_rules SET ${sets.join(', ')} WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      vals,
    );
  }

  async softDelete(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE crm_lead_assignment_rules SET deleted_at = now(), updated_at = now() WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id],
    );
  }

  /** Pick owner from first matching enabled rule; updates round-robin cursor when used. */
  async pickOwner(
    sql: SqlExecutor,
    workspaceId: string,
    ctx: { source?: string | null; leadSourceId?: string | null },
  ): Promise<string | null> {
    const rules = await this.list(sql, workspaceId);
    const sourceNorm = ctx.source?.trim().toLowerCase() ?? '';
    for (const rule of rules) {
      if (!rule.enabled || rule.assignUserIds.length === 0) continue;
      if (rule.leadSourceId && ctx.leadSourceId && rule.leadSourceId !== ctx.leadSourceId) continue;
      if (rule.leadSourceId && !ctx.leadSourceId) continue;
      if (rule.matchSource) {
        const needle = rule.matchSource.trim().toLowerCase();
        if (!sourceNorm.includes(needle) && sourceNorm !== needle) continue;
      }
      if (rule.strategy === 'fixed') {
        return rule.assignUserIds[0] ?? null;
      }
      const idx = rule.roundRobinCursor % rule.assignUserIds.length;
      const userId = rule.assignUserIds[idx] ?? null;
      if (userId) {
        await this.update(sql, workspaceId, rule.id, { roundRobinCursor: rule.roundRobinCursor + 1 });
      }
      return userId;
    }
    return null;
  }
}

function toLeadFormRow(row: CrmLeadFormRecord): LeadFormRow {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    publicToken: row.publicToken,
    enabled: row.enabled,
    defaultSource: row.defaultSource,
    fields: Array.isArray(row.fields) ? row.fields : [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  } as unknown as LeadFormRow;
}

export class CrmLeadFormRepository {
  async list(sql: SqlExecutor, workspaceId: string) {
    // return sql.query<LeadFormRow>(
    //   `SELECT id, name, slug, public_token AS "publicToken", enabled,
    //           default_source AS "defaultSource", created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM crm_lead_forms WHERE workspace_id = $1 AND deleted_at IS NULL ORDER BY name ASC`,
    //   [workspaceId],
    // );
    const rows = await orm().find(CrmLeadFormRecord, {
      where: { workspaceId, deletedAt: IsNull() },
      order: { name: 'ASC' },
    });
    return rows.map(toLeadFormRow);
  }

  async findBySlug(sql: SqlExecutor, workspaceId: string, slug: string) {
    // const rows = await sql.query<LeadFormRow>(
    //   `SELECT id, name, slug, public_token AS "publicToken", enabled,
    //           default_source AS "defaultSource", created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM crm_lead_forms
    //     WHERE workspace_id = $1 AND slug = $2 AND deleted_at IS NULL AND enabled = true`,
    //   [workspaceId, slug],
    // );
    const row = await orm().findOne(CrmLeadFormRecord, {
      where: { workspaceId, slug, deletedAt: IsNull(), enabled: true },
    });
    return row === null ? null : toLeadFormRow(row);
  }

  async findByToken(sql: SqlExecutor, workspaceId: string, token: string) {
    // const rows = await sql.query<LeadFormRow>(
    //   `SELECT id, name, slug, public_token AS "publicToken", enabled,
    //           default_source AS "defaultSource", created_at AS "createdAt", updated_at AS "updatedAt"
    //      FROM crm_lead_forms
    //     WHERE workspace_id = $1 AND public_token = $2 AND deleted_at IS NULL AND enabled = true`,
    //   [workspaceId, token],
    // );
    const row = await orm().findOne(CrmLeadFormRecord, {
      where: { workspaceId, publicToken: token, deletedAt: IsNull(), enabled: true },
    });
    return row === null ? null : toLeadFormRow(row);
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_lead_forms (id, workspace_id, name, slug, public_token, enabled, default_source, fields)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
      [
        row.id,
        row.workspaceId,
        row.name,
        row.slug,
        row.publicToken,
        row.enabled ?? true,
        row.defaultSource ?? null,
        JSON.stringify(row.fields ?? []),
      ],
    );
  }

  async updateFields(sql: SqlExecutor, workspaceId: string, formId: string, fields: unknown): Promise<void> {
    await sql.query(`UPDATE crm_lead_forms SET fields = $3::jsonb, updated_at = now() WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`, [
      workspaceId,
      formId,
      JSON.stringify(fields ?? []),
    ]);
  }
}

export type InvoiceRow = {
  id: string;
  invoiceNumber: string;
  amount: string;
  currency: string;
  status: string;
  dueOn: string | null;
  dealId: string | null;
  dealName: string | null;
  companyName: string | null;
  createdAt: string;
};

export class CrmInvoiceRepository {
  async list(sql: SqlExecutor, workspaceId: string, limit: number, offset: number) {
    const items = await sql.query<InvoiceRow>(
      `SELECT i.id, i.invoice_number AS "invoiceNumber", i.amount::text AS amount, i.currency, i.status,
              to_char(i.due_on, 'YYYY-MM-DD') AS "dueOn", i.deal_id AS "dealId", d.name AS "dealName",
              c.name AS "companyName", i.created_at AS "createdAt"
         FROM crm_invoices i
         LEFT JOIN crm_deals d ON d.id = i.deal_id
         LEFT JOIN crm_companies c ON c.id = i.company_id
        WHERE i.workspace_id = $1 AND i.deleted_at IS NULL
        ORDER BY i.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      [workspaceId],
    );
    // const totalRows = await sql.query<{ count: string }>(
    //   `SELECT count(*)::text AS count FROM crm_invoices WHERE workspace_id = $1 AND deleted_at IS NULL`,
    //   [workspaceId],
    // );
    const total = await orm().count(CrmInvoiceRecord, {
      where: { workspaceId, deletedAt: IsNull() },
    });
    return { items, total };
  }

  async insert(sql: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await sql.query(
      `INSERT INTO crm_invoices (
         id, workspace_id, deal_id, company_id, contact_id, invoice_number, amount, currency, status, due_on, notes, owner_user_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        row.id,
        row.workspaceId,
        row.dealId ?? null,
        row.companyId ?? null,
        row.contactId ?? null,
        row.invoiceNumber,
        row.amount ?? 0,
        row.currency ?? 'USD',
        row.status ?? 'draft',
        row.dueOn ?? null,
        row.notes ?? null,
        row.ownerUserId ?? null,
      ],
    );
  }

  async updateStatus(sql: SqlExecutor, workspaceId: string, id: string, status: string): Promise<void> {
    await sql.query(
      `UPDATE crm_invoices SET status = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id, status],
    );
  }

  async nextNumber(sql: SqlExecutor, workspaceId: string): Promise<string> {
    // const rows = await sql.query<{ count: string }>(
    //   `SELECT count(*)::text AS count FROM crm_invoices WHERE workspace_id = $1`,
    //   [workspaceId],
    // );
    const n = (await orm().count(CrmInvoiceRecord, { where: { workspaceId } })) + 1;
    return `INV-${String(n).padStart(5, '0')}`;
  }
}
