import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { Actor } from '../types/actor.js';
import { audit, json, RECRUIT_SLUGS, renderTemplate, textToHtml } from './common.js';
import { TEMPLATE_VARIABLES } from './defaults.js';
import type { RecruitAccess } from './recruit-access.js';
import type { companyBody, reasonBody, templateBody } from './schemas.js';

const SAMPLE_VARS = {
  candidate: { firstName: 'Alex', lastName: 'Morgan', fullName: 'Alex Morgan', email: 'alex@example.com' },
  job: { title: 'Senior Software Engineer', location: 'Remote', department: 'Engineering' },
  company: { name: 'Acme Inc.' },
  recruiter: { name: 'Jamie Lee', email: 'jamie@acme.com' },
  interview: { title: 'Technical interview', when: 'Tue, 12 May 2026, 10:00 (Asia/Kolkata)', duration: '60 minutes', link: 'https://example.com/join', type: 'Technical' },
  assessment: { name: 'Backend fundamentals', link: 'https://example.com/assessment', deadline: '15 May 2026' },
  offer: { link: 'https://example.com/offer', expires: '20 May 2026' },
  schedule: { link: 'https://example.com/schedule' },
  portal: { link: 'https://example.com/careers/me' },
};

export class RecruitSettingsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
  ) {}

  // --- Rejection reasons -----------------------------------------------------

  async reasons(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      return tx.query(
        `SELECT id, label, category, position, is_active AS "isActive",
                (SELECT count(*)::int FROM ats_applications a WHERE a.rejection_reason_id = r.id) AS "usage"
           FROM ats_rejection_reasons r WHERE workspace_id = $1 ORDER BY position, label`,
        [workspaceId],
      );
    });
  }

  async createReason(actor: Actor, workspaceId: string, body: z.infer<typeof reasonBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_rejection_reasons (id, workspace_id, label, category, is_active, position)
         VALUES ($1,$2,$3,$4,$5,(SELECT COALESCE(max(position),0)+1 FROM ats_rejection_reasons WHERE workspace_id = $2))`,
        [id, workspaceId, body.label, body.category, body.isActive],
      );
      return { id };
    });
  }

  async updateReason(actor: Actor, workspaceId: string, id: string, body: Partial<z.infer<typeof reasonBody>>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      const rows = await tx.query(
        `UPDATE ats_rejection_reasons SET label = COALESCE($3, label), category = COALESCE($4, category), is_active = COALESCE($5, is_active)
          WHERE id = $1 AND workspace_id = $2 RETURNING id`,
        [id, workspaceId, body.label ?? null, body.category ?? null, body.isActive ?? null],
      );
      if (!rows[0]) throw new NotFoundError('Rejection reason', id);
      return { ok: true };
    });
  }

  async deleteReason(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      const used = await tx.query(`SELECT 1 FROM ats_applications WHERE rejection_reason_id = $1 LIMIT 1`, [id]);
      if (used[0]) {
        await tx.query(`UPDATE ats_rejection_reasons SET is_active = false WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
        return { ok: true, archived: true };
      }
      await tx.query(`DELETE FROM ats_rejection_reasons WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
      return { ok: true, archived: false };
    });
  }

  // --- Email templates -------------------------------------------------------

  async templates(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      const items = await tx.query(
        `SELECT id, category, name, subject, body, is_default AS "isDefault", is_active AS "isActive", updated_at AS "updatedAt"
           FROM ats_email_templates WHERE workspace_id = $1 ORDER BY category, is_default DESC, name`,
        [workspaceId],
      );
      return { items, variables: TEMPLATE_VARIABLES };
    });
  }

  async createTemplate(actor: Actor, workspaceId: string, body: z.infer<typeof templateBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      const id = randomUUID();
      await tx.query(
        `INSERT INTO ats_email_templates (id, workspace_id, category, name, subject, body, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, workspaceId, body.category, body.name, body.subject, body.body, body.isActive, actor.userId],
      );
      return { id };
    });
  }

  async updateTemplate(actor: Actor, workspaceId: string, id: string, body: Partial<z.infer<typeof templateBody>>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      const rows = await tx.query(
        `UPDATE ats_email_templates SET category = COALESCE($3, category), name = COALESCE($4, name), subject = COALESCE($5, subject),
                body = COALESCE($6, body), is_active = COALESCE($7, is_active), updated_at = now()
          WHERE id = $1 AND workspace_id = $2 RETURNING id`,
        [id, workspaceId, body.category ?? null, body.name ?? null, body.subject ?? null, body.body ?? null, body.isActive ?? null],
      );
      if (!rows[0]) throw new NotFoundError('Template', id);
      return { ok: true };
    });
  }

  async deleteTemplate(actor: Actor, workspaceId: string, id: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      const rows = await tx.query<{ isDefault: boolean }>(`SELECT is_default AS "isDefault" FROM ats_email_templates WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
      if (!rows[0]) throw new NotFoundError('Template', id);
      if (rows[0].isDefault) throw new ConflictError('DEFAULT_TEMPLATE', 'Default templates can be edited or deactivated, not deleted');
      await tx.query(`DELETE FROM ats_email_templates WHERE id = $1`, [id]);
      return { ok: true };
    });
  }

  previewTemplate(body: { subject: string; body: string }) {
    const subject = renderTemplate(body.subject, SAMPLE_VARS);
    const text = renderTemplate(body.body, SAMPLE_VARS);
    return { subject, text, html: textToHtml(text) };
  }

  // --- Company / careers page -------------------------------------------------

  async company(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.dashboard);
      const rows = await tx.query(
        `SELECT workspace_id AS "workspaceId", slug, name, tagline, about, logo_url AS "logoUrl", cover_url AS "coverUrl", website, industry,
                company_size AS "companySize", headquarters, brand_color AS "brandColor", benefits, social_links AS "socialLinks",
                careers_enabled AS "careersEnabled", updated_at AS "updatedAt"
           FROM ats_company_profiles WHERE workspace_id = $1`,
        [workspaceId],
      );
      return rows[0] ?? null;
    });
  }

  async updateCompany(actor: Actor, workspaceId: string, body: z.infer<typeof companyBody>) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE);
      if (body.slug) {
        const taken = await tx.query(`SELECT 1 FROM ats_company_profiles WHERE lower(slug) = $1 AND workspace_id <> $2`, [body.slug, workspaceId]);
        if (taken[0]) throw new ConflictError('COMPANY_SLUG_TAKEN', 'That careers page address is already taken');
      }
      const map: Record<string, string> = {
        slug: 'slug',
        name: 'name',
        tagline: 'tagline',
        about: 'about',
        logoUrl: 'logo_url',
        coverUrl: 'cover_url',
        website: 'website',
        industry: 'industry',
        companySize: 'company_size',
        headquarters: 'headquarters',
        brandColor: 'brand_color',
        benefits: 'benefits',
        socialLinks: 'social_links',
        careersEnabled: 'careers_enabled',
      };
      const sets: string[] = [];
      const params: unknown[] = [workspaceId];
      for (const [key, value] of Object.entries(body)) {
        const column = map[key];
        if (!column || value === undefined) continue;
        params.push(column === 'social_links' ? json(value) : value);
        sets.push(`${column} = $${params.length}${column === 'social_links' ? '::jsonb' : ''}`);
      }
      if (sets.length > 0) {
        await tx.query(`UPDATE ats_company_profiles SET ${sets.join(', ')}, updated_at = now() WHERE workspace_id = $1`, params);
        await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'company_profile', entityId: workspaceId, action: 'updated', data: { fields: Object.keys(body) } });
      }
      return { ok: true };
    });
  }

  // --- Team picker ------------------------------------------------------------

  async members(actor: Actor, workspaceId: string, q?: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.dashboard);
      return tx.query(
        `SELECT u.id, u.email, trim(concat_ws(' ', u.first_name, u.last_name)) AS name, u.timezone, e.avatar_url AS "avatarUrl"
           FROM core_members m JOIN core_users u ON u.id = m.user_id
           LEFT JOIN peo_employees e ON e.workspace_id = m.workspace_id AND e.user_id = u.id AND e.deleted_at IS NULL
          WHERE m.workspace_id = $1 AND m.deleted_at IS NULL AND u.deleted_at IS NULL
            AND ($2::text IS NULL OR u.first_name || ' ' || u.last_name ILIKE '%' || $2 || '%' OR u.email ILIKE '%' || $2 || '%')
          ORDER BY u.first_name, u.last_name LIMIT 100`,
        [workspaceId, q?.trim() || null],
      );
    });
  }
}
