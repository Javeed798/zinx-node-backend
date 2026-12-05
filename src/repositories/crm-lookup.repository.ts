import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import { CrmIndustryRecord } from '../persistence/crm-industry.record.js';
import { CrmLeadSourceRecord } from '../persistence/crm-lead-source.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

export type IndustryRow = { id: string; code: string; name: string };
export type LeadSourceRow = { id: string; code: string; name: string; category: string | null };

export type ContactConsentRow = {
  id: string;
  channel: string;
  purpose: string;
  consentStatus: string;
  recordedAt: string;
  withdrawnAt: string | null;
  recordedByName: string | null;
};

const DEFAULT_INDUSTRIES: { code: string; name: string }[] = [
  { code: 'technology', name: 'Technology' },
  { code: 'financial_services', name: 'Financial services' },
  { code: 'healthcare', name: 'Healthcare' },
  { code: 'retail', name: 'Retail' },
  { code: 'manufacturing', name: 'Manufacturing' },
  { code: 'professional_services', name: 'Professional services' },
  { code: 'other', name: 'Other' },
];

const DEFAULT_LEAD_SOURCES: { code: string; name: string; category: string }[] = [
  { code: 'website', name: 'Website', category: 'inbound' },
  { code: 'referral', name: 'Referral', category: 'inbound' },
  { code: 'event', name: 'Event / trade show', category: 'inbound' },
  { code: 'outbound', name: 'Outbound', category: 'outbound' },
  { code: 'partner', name: 'Partner', category: 'partner' },
  { code: 'other', name: 'Other', category: 'other' },
];

export class CrmLookupRepository {
  async ensureDefaults(sql: SqlExecutor, workspaceId: string): Promise<void> {
    for (const row of DEFAULT_INDUSTRIES) {
      await sql.query(
        `INSERT INTO crm_industries (id, workspace_id, code, name)
         SELECT $1::uuid, $2::uuid, $3::varchar, $4::varchar
          WHERE NOT EXISTS (
            SELECT 1 FROM crm_industries
             WHERE workspace_id = $2 AND code = $3 AND deleted_at IS NULL
          )`,
        [randomUUID(), workspaceId, row.code, row.name],
      );
    }
    for (const row of DEFAULT_LEAD_SOURCES) {
      await sql.query(
        `INSERT INTO crm_lead_sources (id, workspace_id, code, name, category)
         SELECT $1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar
          WHERE NOT EXISTS (
            SELECT 1 FROM crm_lead_sources
             WHERE workspace_id = $2 AND code = $3 AND deleted_at IS NULL
          )`,
        [randomUUID(), workspaceId, row.code, row.name, row.category],
      );
    }
  }

  async listIndustries(sql: SqlExecutor, workspaceId: string): Promise<IndustryRow[]> {
    // return sql.query<IndustryRow>(
    //   `SELECT id, code, name FROM crm_industries
    //     WHERE workspace_id = $1 AND deleted_at IS NULL AND is_active = true
    //     ORDER BY name`,
    //   [workspaceId],
    // );
    const rows = await orm().find(CrmIndustryRecord, {
      where: { workspaceId, deletedAt: IsNull(), isActive: true },
      order: { name: 'ASC' },
    });
    return rows.map((row) => ({ id: row.id, code: row.code, name: row.name }));
  }

  async listLeadSources(sql: SqlExecutor, workspaceId: string): Promise<LeadSourceRow[]> {
    // return sql.query<LeadSourceRow>(
    //   `SELECT id, code, name, category FROM crm_lead_sources
    //     WHERE workspace_id = $1 AND deleted_at IS NULL AND is_active = true
    //     ORDER BY name`,
    //   [workspaceId],
    // );
    const rows = await orm().find(CrmLeadSourceRecord, {
      where: { workspaceId, deletedAt: IsNull(), isActive: true },
      order: { name: 'ASC' },
    });
    return rows.map((row) => ({ id: row.id, code: row.code, name: row.name, category: row.category }));
  }

  async findLeadSource(sql: SqlExecutor, workspaceId: string, id: string): Promise<LeadSourceRow | null> {
    // const rows = await sql.query<LeadSourceRow>(
    //   `SELECT id, code, name, category FROM crm_lead_sources
    //     WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, id],
    // );
    const row = await orm().findOne(CrmLeadSourceRecord, {
      where: { workspaceId, id, deletedAt: IsNull() },
    });
    if (row === null) return null;
    return { id: row.id, code: row.code, name: row.name, category: row.category };
  }

  async insertLeadSource(
    sql: SqlExecutor,
    workspaceId: string,
    row: { id: string; code: string; name: string; category: string | null },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO crm_lead_sources (id, workspace_id, code, name, category)
       VALUES ($1, $2, $3, $4, $5)`,
      [row.id, workspaceId, row.code, row.name, row.category],
    );
  }

  async updateLeadSource(
    sql: SqlExecutor,
    workspaceId: string,
    id: string,
    patch: { name?: string; category?: string | null; isActive?: boolean },
  ): Promise<void> {
    const fields: string[] = [];
    const params: unknown[] = [workspaceId, id];
    if (patch.name !== undefined) {
      params.push(patch.name);
      fields.push(`name = $${params.length}`);
    }
    if (patch.category !== undefined) {
      params.push(patch.category);
      fields.push(`category = $${params.length}`);
    }
    if (patch.isActive !== undefined) {
      params.push(patch.isActive);
      fields.push(`is_active = $${params.length}`);
    }
    if (fields.length === 0) return;
    fields.push('updated_at = now()');
    await sql.query(
      `UPDATE crm_lead_sources SET ${fields.join(', ')}
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async softDeleteLeadSource(sql: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await sql.query(
      `UPDATE crm_lead_sources
          SET deleted_at = now(), is_active = false, updated_at = now()
        WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [workspaceId, id],
    );
  }

  async findIndustry(sql: SqlExecutor, workspaceId: string, id: string): Promise<IndustryRow | null> {
    // const rows = await sql.query<IndustryRow>(
    //   `SELECT id, code, name FROM crm_industries
    //     WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, id],
    // );
    const row = await orm().findOne(CrmIndustryRecord, {
      where: { workspaceId, id, deletedAt: IsNull() },
    });
    if (row === null) return null;
    return { id: row.id, code: row.code, name: row.name };
  }

  async insertConsent(
    sql: SqlExecutor,
    input: {
      contactId: string;
      channel: string;
      purpose: string;
      consentStatus: string;
      recordedBy: string | null;
      withdrawnAt?: string | null;
    },
  ): Promise<void> {
    await sql.query(
      `INSERT INTO crm_contact_consents (id, contact_id, channel, purpose, consent_status, recorded_by, withdrawn_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        randomUUID(),
        input.contactId,
        input.channel,
        input.purpose,
        input.consentStatus,
        input.recordedBy,
        input.withdrawnAt ?? null,
      ],
    );
  }

  async listConsents(sql: SqlExecutor, contactId: string): Promise<ContactConsentRow[]> {
    return sql.query<ContactConsentRow>(
      `SELECT c.id, c.channel, c.purpose, c.consent_status AS "consentStatus",
              c.recorded_at AS "recordedAt", c.withdrawn_at AS "withdrawnAt",
              trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) AS "recordedByName"
         FROM crm_contact_consents c
         LEFT JOIN core_users u ON u.id = c.recorded_by
        WHERE c.contact_id = $1
        ORDER BY c.recorded_at DESC
        LIMIT 50`,
      [contactId],
    );
  }
}
