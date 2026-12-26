import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { NotFoundError } from '../errors/not-found-error.js';
import { requireProductOrOpen, workspaceById, ModuleAccess } from '../platform/module-access.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import { hashToken, randomToken } from '../security/token-hash.js';
import type { Actor } from '../types/actor.js';

export const PTR_SLUGS = {
  portal: 'crm.partners.portal',
} as const;

export const settingsBody = z.object({
  enabled: z.boolean().optional(),
  headline: z.string().trim().min(2).max(160).optional(),
  intro: z.string().trim().max(2000).nullable().optional(),
});
export const inviteBody = z.object({
  companyId: z.string().uuid(),
  email: z.string().trim().email().max(200),
});
export const workspaceIdParam = z.string().uuid();
export const tokenParam = z.string().trim().regex(/^[a-f0-9]{64}$/);

export class PartnerPortalService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ModuleAccess,
  ) {}

  async settings(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PTR_SLUGS.portal);
      await this.ensure(tx, scope.organizationId, workspaceId);
      const [row] = await tx.query(`SELECT enabled, headline, intro FROM crm_partner_settings WHERE workspace_id = $1`, [workspaceId]);
      return { ...row, publicPath: `/partner/${workspaceId}` };
    });
  }

  async updateSettings(actor: Actor, workspaceId: string, body: z.infer<typeof settingsBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PTR_SLUGS.portal);
      this.access.require(scope, PTR_SLUGS.portal, AccessLevel.UPDATE);
      await this.ensure(tx, scope.organizationId, workspaceId);
      await tx.query(
        `UPDATE crm_partner_settings SET enabled = coalesce($2, enabled), headline = coalesce($3, headline),
           intro = CASE WHEN $4::boolean THEN $5 ELSE intro END, updated_at = now()
         WHERE workspace_id = $1`,
        [workspaceId, body.enabled ?? null, body.headline ?? null, body.intro !== undefined, body.intro ?? null],
      );
      const [row] = await tx.query(`SELECT enabled, headline, intro FROM crm_partner_settings WHERE workspace_id = $1`, [workspaceId]);
      return { ...row, publicPath: `/partner/${workspaceId}` };
    });
  }

  async companies(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, PTR_SLUGS.portal);
      return tx.query(
        `SELECT id, name FROM crm_companies WHERE workspace_id = $1 AND deleted_at IS NULL ORDER BY name LIMIT 200`,
        [workspaceId],
      );
    });
  }

  async invite(actor: Actor, workspaceId: string, body: z.infer<typeof inviteBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PTR_SLUGS.portal);
      this.access.require(scope, PTR_SLUGS.portal, AccessLevel.WRITE);
      await this.ensure(tx, scope.organizationId, workspaceId);
      const companies = await tx.query<{ id: string; name: string }>(`SELECT id, name FROM crm_companies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [body.companyId, workspaceId]);
      const company = companies[0];
      if (!company) throw new NotFoundError('Company');
      const token = randomToken();
      await tx.query(
        `INSERT INTO crm_partner_tokens (id, workspace_id, company_id, email, token_hash, expires_at)
         VALUES ($1,$2,$3,$4,$5, now() + interval '30 days')`,
        [randomUUID(), workspaceId, body.companyId, body.email, hashToken(token)],
      );
      return { token, path: `/partner/${workspaceId}/${token}`, companyName: company.name };
    });
  }

  async publicHome(workspaceId: string) {
    return this.sql.read(async (tx) => {
      const portal = await this.publicPortal(tx, workspaceId);
      return { workspace: { name: portal.name }, headline: portal.headline, intro: portal.intro };
    });
  }

  async publicDesk(workspaceId: string, token: string) {
    return this.sql.read(async (tx) => {
      await this.publicPortal(tx, workspaceId);
      const rows = await tx.query<{ companyId: string; email: string; companyName: string }>(
        `SELECT t.company_id AS "companyId", t.email, c.name AS "companyName"
           FROM crm_partner_tokens t JOIN crm_companies c ON c.id = t.company_id
          WHERE t.workspace_id = $1 AND t.token_hash = $2 AND t.expires_at > now()`,
        [workspaceId, hashToken(token)],
      );
      const partner = rows[0];
      if (!partner) throw new NotFoundError('Partner link');
      const deals = await tx.query(
        `SELECT d.id, d.name, d.amount, d.currency, d.status, s.name AS stage
           FROM crm_deals d LEFT JOIN crm_pipeline_stages s ON s.id = d.stage_id
          WHERE d.workspace_id = $1 AND d.company_id = $2 AND d.deleted_at IS NULL
          ORDER BY d.updated_at DESC LIMIT 40`,
        [workspaceId, partner.companyId],
      );
      return { partner, deals };
    });
  }

  private async ensure(tx: SqlExecutor, organizationId: string, workspaceId: string) {
    await tx.query(
      `INSERT INTO crm_partner_settings (workspace_id, organization_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [workspaceId, organizationId],
    );
  }

  private async publicPortal(tx: SqlExecutor, workspaceId: string) {
    const workspace = await workspaceById(tx, workspaceId);
    await requireProductOrOpen(tx, workspaceId, 'crm', 'Partner desk');
    const rows = await tx.query<{ enabled: boolean; headline: string; intro: string | null }>(
      `SELECT enabled, headline, intro FROM crm_partner_settings WHERE workspace_id = $1`,
      [workspaceId],
    );
    if (!rows[0]?.enabled) throw new NotFoundError('Partner desk');
    return { ...workspace, ...rows[0] };
  }
}
