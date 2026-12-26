import { ConflictError } from '../../errors/conflict-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { audit, RECRUIT_SLUGS, recordEvent, userName } from '../common.js';
import type { RecruitAccess, RecruitScope } from '../recruit-access.js';
import { type BlindRevealAt, loadPrograms, type ProgramSettings } from './program-settings.js';

/** Stage categories at or after each reveal point. */
const REVEALED_AT: Record<BlindRevealAt, readonly string[]> = {
  screen: ['shortlisted', 'assessment', 'interview', 'final', 'selected', 'offer', 'hired'],
  interview: ['interview', 'final', 'selected', 'offer', 'hired'],
  offer: ['offer', 'hired'],
};

/** Fields removed from any row that describes a blinded candidate. */
const IDENTITY_KEYS = ['email', 'phone', 'photoUrl', 'links', 'linkedinUrl', 'githubUrl', 'portfolioUrl', 'websiteUrl', 'accountId', 'sourceDetail'] as const;

export function blindAlias(candidateId: string): string {
  return `Candidate ${candidateId.replace(/-/g, '').slice(0, 6).toUpperCase()}`;
}

export type BlindState = { active: boolean; revealAt: BlindRevealAt; canReveal: boolean };

/**
 * Blind review: hiring-team members evaluate skills and experience without the candidate's
 * name, photo, contact details or (optionally) education, until the application reaches the
 * reveal point or the reviewer records a reason to reveal (audited). Recruiters run the process
 * and are exempt unless the workspace says otherwise. Redaction happens on the server so hidden
 * fields never reach the browser.
 */
export class BlindReview {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
  ) {}

  private exempt(scope: RecruitScope, programs: ProgramSettings): boolean {
    if (scope.privileged) return true;
    return this.access.isRecruiter(scope) && !programs.blind.includeRecruiters;
  }

  /** Application ids (of those given) the viewer must see blinded. */
  async blinded(tx: SqlExecutor, scope: RecruitScope, applicationIds: readonly string[]): Promise<Set<string>> {
    if (applicationIds.length === 0) return new Set();
    const programs = await loadPrograms(tx, scope.workspaceId);
    if (this.exempt(scope, programs)) return new Set();
    const rows = await tx.query<{ id: string }>(
      `SELECT a.id FROM ats_applications a JOIN ats_jobs j ON j.id = a.job_id JOIN ats_pipeline_stages s ON s.id = a.stage_id
        WHERE a.id = ANY($1::uuid[])
          AND (j.blind_review = 'on' OR (j.blind_review = 'inherit' AND $2::boolean))
          AND NOT (s.category = ANY($3::text[]) OR a.status = 'hired')
          AND NOT EXISTS (SELECT 1 FROM ats_blind_reveals r WHERE r.application_id = a.id AND r.user_id = $4)`,
      [applicationIds, programs.blind.enabled, REVEALED_AT[programs.blind.revealAt], scope.userId],
    );
    return new Set(rows.map((r) => r.id));
  }

  async state(tx: SqlExecutor, scope: RecruitScope, applicationId: string): Promise<BlindState> {
    const programs = await loadPrograms(tx, scope.workspaceId);
    const active = (await this.blinded(tx, scope, [applicationId])).has(applicationId);
    return { active, revealAt: programs.blind.revealAt, canReveal: active && this.access.can(scope, RECRUIT_SLUGS.candidates, AccessLevel.WRITE) };
  }

  async hideEducation(tx: SqlExecutor, workspaceId: string): Promise<boolean> {
    return (await loadPrograms(tx, workspaceId)).blind.hideEducation;
  }

  /**
   * Redacts rows in place. `idOf` gives the row's application id, `candidateOf` its candidate id;
   * name fields (`firstName`/`lastName` or `candidateName`) are replaced by a stable alias.
   */
  redactRows<T extends Record<string, unknown>>(rows: T[], blinded: Set<string>, idOf: (row: T) => string, candidateOf: (row: T) => string, hideEducation: boolean): T[] {
    if (blinded.size === 0) return rows;
    for (const row of rows) {
      if (!blinded.has(idOf(row))) continue;
      redactCandidate(row, candidateOf(row), hideEducation);
    }
    return rows;
  }

  async reveal(actor: Actor, workspaceId: string, applicationId: string, reason: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.candidates);
      this.access.require(scope, RECRUIT_SLUGS.candidates, AccessLevel.WRITE, 'You cannot reveal candidate identity');
      const app = await this.access.requireApplication(tx, scope, applicationId);
      if (!(await this.blinded(tx, scope, [applicationId])).has(applicationId)) throw new ConflictError('NOT_BLINDED', 'This application is not blinded for you');
      await tx.query(
        `INSERT INTO ats_blind_reveals (application_id, user_id, workspace_id, reason) VALUES ($1,$2,$3,$4) ON CONFLICT (application_id, user_id) DO NOTHING`,
        [applicationId, actor.userId, workspaceId, reason],
      );
      await audit(tx, { workspaceId, actor: { type: 'user', id: actor.userId }, entity: 'application', entityId: applicationId, action: 'blind_revealed', data: { reason: reason.slice(0, 500) } });
      await recordEvent(tx, {
        workspaceId,
        applicationId,
        candidateId: app.candidateId,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        type: 'blind_revealed',
        data: { reason: reason.slice(0, 500) },
      });
      return { revealed: true };
    });
  }
}

export function redactCandidate(row: Record<string, unknown>, candidateId: string, hideEducation: boolean): void {
  const alias = blindAlias(candidateId);
  if ('firstName' in row) row.firstName = alias;
  if ('lastName' in row) row.lastName = '';
  if ('candidateName' in row) row.candidateName = alias;
  if ('name' in row && 'candidateId' in row) row.name = alias;
  for (const key of IDENTITY_KEYS) if (key in row) row[key] = key === 'links' ? {} : null;
  if (hideEducation && 'education' in row) row.education = [];
  row.blinded = true;
}
