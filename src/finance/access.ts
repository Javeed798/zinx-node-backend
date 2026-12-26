import { randomUUID } from 'node:crypto';

import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { PeopleAccess, PeopleScope } from '../services/people/people-access.js';
import type { AuditActor } from '../supply/common.js';
import type { Actor } from '../types/actor.js';
import { DEFAULT_CHART } from './common.js';

export type FinanceSettings = {
  baseCurrency: string;
  fiscalYearStartMonth: number;
  lockDate: string | null;
  autoPost: boolean;
  lastSyncedAt: string | null;
};

export type FinanceScope = PeopleScope & {
  readonly actor: Actor;
  readonly settings: FinanceSettings;
  readonly auditActor: AuditActor;
};

const ensured = new Set<string>();

/** Seeds settings and the default chart of accounts; the base currency follows Supply's when it is set. */
export async function ensureFinanceDefaults(tx: SqlExecutor, organizationId: string, workspaceId: string): Promise<void> {
  await tx.query(
    `INSERT INTO fin_settings (workspace_id, organization_id, base_currency)
     VALUES ($1, $2, coalesce((SELECT base_currency FROM scm_settings WHERE workspace_id = $1), 'USD'))
     ON CONFLICT (workspace_id) DO NOTHING`,
    [workspaceId, organizationId],
  );
  for (const account of DEFAULT_CHART) {
    await tx.query(
      `INSERT INTO fin_accounts (id, workspace_id, code, name, account_type, subtype, system_key)
       SELECT $1, $2, $3, $4, $5, $6, $7
        WHERE NOT EXISTS (SELECT 1 FROM fin_accounts WHERE workspace_id = $2 AND (lower(code) = lower($3) OR system_key = $7))`,
      [randomUUID(), workspaceId, account.code, account.name, account.type, account.subtype, account.systemKey ?? null],
    );
  }
}

export async function loadFinanceSettings(tx: SqlExecutor, workspaceId: string): Promise<FinanceSettings> {
  const rows = await tx.query<FinanceSettings>(
    `SELECT base_currency AS "baseCurrency", fiscal_year_start_month AS "fiscalYearStartMonth",
            lock_date::text AS "lockDate", auto_post AS "autoPost", last_synced_at AS "lastSyncedAt"
       FROM fin_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  return rows[0] ?? { baseCurrency: 'USD', fiscalYearStartMonth: 4, lockDate: null, autoPost: true, lastSyncedAt: null };
}

/**
 * Finance authorization: route gates enforce the per-slug level; this resolves the
 * workspace (rejecting non-members and other organizations) and its finance settings.
 */
export class FinanceAccess {
  constructor(
    private readonly people: PeopleAccess,
    private readonly sql: UnitOfWork,
  ) {}

  async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string): Promise<FinanceScope> {
    const base = await this.people.scope(tx, actor, workspaceId, slug);
    await this.ensureDefaults(base.organizationId, workspaceId);
    const settings = await loadFinanceSettings(tx, workspaceId);
    return { ...base, actor, settings, auditActor: { type: 'user', id: actor.userId } };
  }

  async ensureDefaults(organizationId: string, workspaceId: string): Promise<void> {
    if (ensured.has(workspaceId)) return;
    await this.sql.run((tx) => ensureFinanceDefaults(tx, organizationId, workspaceId));
    ensured.add(workspaceId);
  }
}
