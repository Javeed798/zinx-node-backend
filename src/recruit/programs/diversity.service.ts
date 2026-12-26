import type { z } from 'zod';

import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { audit, RECRUIT_SLUGS } from '../common.js';
import type { RecruitAccess } from '../recruit-access.js';
import { loadPrograms } from './program-settings.js';
import type { selfIdBody } from './programs.schemas.js';

export const DIMENSIONS = ['gender', 'ethnicity', 'veteran', 'disability', 'ageBand'] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export const SELF_ID_OPTIONS: Record<Dimension, readonly string[]> = {
  gender: ['woman', 'man', 'non_binary', 'self_describe', 'decline'],
  ethnicity: ['asian', 'black', 'hispanic_latino', 'middle_eastern_north_african', 'indigenous', 'pacific_islander', 'white', 'multiracial', 'other', 'decline'],
  veteran: ['yes', 'no', 'decline'],
  disability: ['yes', 'no', 'decline'],
  ageBand: ['under_25', '25_34', '35_44', '45_54', '55_plus', 'decline'],
};

const COLUMN: Record<Dimension, string> = { gender: 'gender', ethnicity: 'ethnicity', veteran: 'veteran', disability: 'disability', ageBand: 'age_band' };

/** Funnel steps, each "reached" if the application ever entered (or sits in) a stage of these categories. */
const STEPS = [
  { key: 'applied', categories: null },
  { key: 'screened', categories: ['screening', 'review', 'shortlisted', 'assessment', 'interview', 'final', 'selected', 'offer', 'hired'] },
  { key: 'interviewed', categories: ['interview', 'final', 'selected', 'offer', 'hired'] },
  { key: 'offered', categories: ['offer', 'hired'] },
  { key: 'hired', categories: ['hired'] },
] as const;

/** Four-fifths rule: a group selected at under 80% of the best group's rate is flagged. */
export const ADVERSE_IMPACT_RATIO = 0.8;

export type FunnelCell = { value: string; counts: (number | null)[]; selectionRate: number | null; impactRatio: number | null; flagged: boolean };

/**
 * k-anonymous funnel for one dimension: any cell under `k` is suppressed (null), and so is the
 * group's selection rate, so small groups cannot be re-identified by subtraction.
 */
export function funnelTable(rows: { value: string; step: number; n: number }[], k: number): FunnelCell[] {
  const byValue = new Map<string, number[]>();
  for (const row of rows) {
    const counts = byValue.get(row.value) ?? STEPS.map(() => 0);
    counts[row.step] = row.n;
    byValue.set(row.value, counts);
  }
  const cells = [...byValue.entries()].map(([value, counts]) => {
    const applied = counts[0] ?? 0;
    const hired = counts[STEPS.length - 1] ?? 0;
    const visible = applied >= k;
    return {
      value,
      counts: counts.map((n) => (visible && (n === 0 || n >= k) ? n : null)),
      selectionRate: visible ? hired / applied : null,
      impactRatio: null as number | null,
      flagged: false,
    };
  });
  const best = Math.max(0, ...cells.filter((c) => c.value !== 'decline').map((c) => c.selectionRate ?? 0));
  for (const cell of cells) {
    if (cell.selectionRate === null || best === 0 || cell.value === 'decline') continue;
    cell.impactRatio = Math.round((cell.selectionRate / best) * 100) / 100;
    cell.flagged = cell.impactRatio < ADVERSE_IMPACT_RATIO;
  }
  return cells.sort((a, b) => (b.counts[0] ?? -1) - (a.counts[0] ?? -1));
}

/**
 * Voluntary self-identification.
 *  - Stored per application in its own table; never returned with candidate or application data,
 *    and never visible to the hiring team (the diversity slug is HR/admin only).
 *  - The candidate can change or withdraw it at any time; erasure deletes it.
 *  - Reports are aggregate only, with k-anonymity and the four-fifths adverse impact check.
 */
export class DiversityService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
  ) {}

  private async ownApplication(tx: SqlExecutor, accountId: string, applicationId: string) {
    const [row] = await tx.query<{ workspaceId: string; jobId: string }>(
      `SELECT workspace_id AS "workspaceId", job_id AS "jobId" FROM ats_applications WHERE id = $1 AND account_id = $2`,
      [applicationId, accountId],
    );
    if (!row) throw new NotFoundError('Application', applicationId);
    return row;
  }

  async candidateForm(accountId: string, applicationId: string) {
    return this.sql.read(async (tx) => {
      const app = await this.ownApplication(tx, accountId, applicationId);
      const programs = await loadPrograms(tx, app.workspaceId);
      const [row] = await tx.query(
        `SELECT gender, ethnicity, veteran, disability, age_band AS "ageBand", updated_at AS "updatedAt" FROM ats_diversity_responses WHERE application_id = $1`,
        [applicationId],
      );
      return { enabled: programs.diversity.enabled, intro: programs.diversity.intro, options: SELF_ID_OPTIONS, response: row ?? null };
    });
  }

  async candidateSave(accountId: string, applicationId: string, body: z.infer<typeof selfIdBody>) {
    return this.sql.run(async (tx) => {
      const app = await this.ownApplication(tx, accountId, applicationId);
      const programs = await loadPrograms(tx, app.workspaceId);
      if (!programs.diversity.enabled) throw new NotFoundError('Self-identification', applicationId);
      await tx.query(
        `INSERT INTO ats_diversity_responses (application_id, workspace_id, job_id, gender, ethnicity, veteran, disability, age_band)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (application_id) DO UPDATE SET gender = $4, ethnicity = $5, veteran = $6, disability = $7, age_band = $8, updated_at = now()`,
        [applicationId, app.workspaceId, app.jobId, body.gender ?? null, body.ethnicity ?? null, body.veteran ?? null, body.disability ?? null, body.ageBand ?? null],
      );
      return { saved: true };
    });
  }

  async candidateWithdraw(accountId: string, applicationId: string) {
    return this.sql.run(async (tx) => {
      await this.ownApplication(tx, accountId, applicationId);
      await tx.query(`DELETE FROM ats_diversity_responses WHERE application_id = $1`, [applicationId]);
      return { withdrawn: true };
    });
  }

  /** A write transaction: every view of the report is audited. */
  async report(actor: Actor, workspaceId: string, query: { days: number; jobId?: string }) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.diversity);
      this.access.require(scope, RECRUIT_SLUGS.diversity, AccessLevel.READ, 'Diversity reports are limited to HR');
      const k = Math.max(3, (await loadPrograms(tx, workspaceId)).diversity.minGroupSize);
      const params = [workspaceId, query.days, query.jobId ?? null];
      const base = `a.workspace_id = $1 AND a.applied_at > now() - make_interval(days => $2::int) AND ($3::uuid IS NULL OR a.job_id = $3)`;
      const [coverage] = await tx.query<{ applications: number; responses: number }>(
        `SELECT count(*)::int AS applications, count(d.application_id)::int AS responses
           FROM ats_applications a LEFT JOIN ats_diversity_responses d ON d.application_id = a.id WHERE ${base}`,
        params,
      );
      const reached = STEPS.map((step, index) =>
        step.categories === null
          ? `SELECT ${index} AS step, a.id FROM ats_applications a WHERE ${base}`
          : `SELECT ${index} AS step, a.id FROM ats_applications a
              WHERE ${base} AND (EXISTS (SELECT 1 FROM ats_pipeline_stages s WHERE s.id = a.stage_id AND s.category IN (${step.categories.map((c) => `'${c}'`).join(',')}))
                OR EXISTS (SELECT 1 FROM ats_application_events e JOIN ats_pipeline_stages s ON s.id = e.to_stage_id
                            WHERE e.application_id = a.id AND s.category IN (${step.categories.map((c) => `'${c}'`).join(',')}))
                ${step.key === 'hired' ? `OR a.status = 'hired'` : ''})`,
      ).join(' UNION ALL ');
      const dimensions: Record<string, FunnelCell[]> = {};
      for (const dimension of DIMENSIONS) {
        const rows = await tx.query<{ value: string; step: number; n: number }>(
          `SELECT COALESCE(d.${COLUMN[dimension]}, 'decline') AS value, r.step, count(*)::int AS n
             FROM (${reached}) r JOIN ats_diversity_responses d ON d.application_id = r.id
            GROUP BY 1, 2`,
          params,
        );
        dimensions[dimension] = funnelTable(rows, k);
      }
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'diversity_report', entityId: null, action: 'viewed', data: { days: query.days, jobId: query.jobId ?? null } });
      return {
        minGroupSize: k,
        steps: STEPS.map((s) => s.key),
        coverage: { ...coverage, rate: coverage?.applications ? Math.round((coverage.responses / coverage.applications) * 1000) / 10 : 0 },
        dimensions,
        threshold: ADVERSE_IMPACT_RATIO,
      };
    });
  }
}
