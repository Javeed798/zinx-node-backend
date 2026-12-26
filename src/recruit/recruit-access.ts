import { AuthorizationError } from '../errors/authorization-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { PeopleAccess, PeopleScope } from '../services/people/people-access.js';
import type { Actor } from '../types/actor.js';
import { RECRUIT_SLUGS } from './common.js';
import { ensureWorkspaceDefaults } from './defaults.js';

export type RecruitScope = PeopleScope & {
  readonly actor: Actor;
  /** Effective levels on every recruiting slug, so services can make row-level decisions. */
  readonly levels: Readonly<Record<string, number>>;
};

const ensured = new Set<string>();

/**
 * Recruiting authorization on top of `PeopleAccess`.
 * - Route gates already enforce the minimum level per slug.
 * - Row-level: managers (UPDATE on candidates) see everything; hiring-team members
 *   see their jobs; interviewers see only applications they interview.
 */
export class RecruitAccess {
  constructor(
    private readonly people: PeopleAccess,
    private readonly permissions: PermissionService,
    private readonly sql: UnitOfWork,
  ) {}

  async scope(tx: SqlExecutor, actor: Actor, workspaceId: string, slug: string): Promise<RecruitScope> {
    const base = await this.people.scope(tx, actor, workspaceId, slug);
    const all = base.privileged ? {} : await this.permissions.levelsForUser(actor);
    const levels: Record<string, number> = {};
    for (const value of Object.values(RECRUIT_SLUGS)) {
      levels[value] = base.privileged ? AccessLevel.ALL : (all[value] ?? 0);
    }
    await this.ensureDefaults(workspaceId);
    return { ...base, actor, levels };
  }

  /** Runs in its own write transaction because callers are often inside read-only ones. */
  async ensureDefaults(workspaceId: string): Promise<void> {
    if (ensured.has(workspaceId)) return;
    await this.sql.run((tx) => ensureWorkspaceDefaults(tx, workspaceId));
    ensured.add(workspaceId);
  }

  level(scope: RecruitScope, slug: string): number {
    return scope.privileged ? AccessLevel.ALL : (scope.levels[slug] ?? 0);
  }

  can(scope: RecruitScope, slug: string, minimum: number): boolean {
    return this.level(scope, slug) >= minimum;
  }

  require(scope: RecruitScope, slug: string, minimum: number, message = 'You do not have permission for this action'): void {
    if (!this.can(scope, slug, minimum)) throw new AuthorizationError('RECRUIT_FORBIDDEN', message);
  }

  /** Recruiters / HR who administer the whole candidate database. */
  isRecruiter(scope: RecruitScope): boolean {
    return this.can(scope, RECRUIT_SLUGS.candidates, AccessLevel.UPDATE);
  }

  /** Job ids visible to a non-recruiter: hiring team membership or assigned interviews. Null = all. */
  async visibleJobIds(tx: SqlExecutor, scope: RecruitScope): Promise<string[] | null> {
    if (this.isRecruiter(scope) || this.can(scope, RECRUIT_SLUGS.jobs, AccessLevel.UPDATE)) return null;
    const rows = await tx.query<{ id: string }>(
      `SELECT j.id FROM ats_jobs j
        WHERE j.workspace_id = $1 AND j.deleted_at IS NULL
          AND (j.hiring_manager_id = $2 OR j.created_by = $2
               OR EXISTS (SELECT 1 FROM ats_job_team t WHERE t.job_id = j.id AND t.user_id = $2))`,
      [scope.workspaceId, scope.userId],
    );
    return rows.map((row) => row.id);
  }

  /** Application ids an interviewer can open because they are on one of its interviews. */
  async interviewApplicationIds(tx: SqlExecutor, scope: RecruitScope): Promise<string[]> {
    const rows = await tx.query<{ id: string }>(
      `SELECT DISTINCT i.application_id AS id
         FROM ats_interviews i JOIN ats_interview_participants p ON p.interview_id = i.id
        WHERE i.workspace_id = $1 AND p.user_id = $2`,
      [scope.workspaceId, scope.userId],
    );
    return rows.map((row) => row.id);
  }

  async jobRoles(tx: SqlExecutor, jobId: string, userId: string): Promise<string[]> {
    const rows = await tx.query<{ role: string }>(
      `SELECT role FROM ats_job_team WHERE job_id = $1 AND user_id = $2
       UNION SELECT 'hiring_manager' FROM ats_jobs WHERE id = $1 AND hiring_manager_id = $2
       UNION SELECT 'owner' FROM ats_jobs WHERE id = $1 AND created_by = $2`,
      [jobId, userId],
    );
    return rows.map((row) => row.role);
  }

  async canSeeApplication(tx: SqlExecutor, scope: RecruitScope, application: { id: string; jobId: string }): Promise<boolean> {
    if (this.isRecruiter(scope)) return true;
    const jobs = await this.visibleJobIds(tx, scope);
    if (jobs === null || jobs.includes(application.jobId)) return true;
    const rows = await tx.query<{ ok: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM ats_interviews i JOIN ats_interview_participants p ON p.interview_id = i.id
          WHERE i.application_id = $1 AND p.user_id = $2) AS ok`,
      [application.id, scope.userId],
    );
    return rows[0]?.ok === true;
  }

  async requireApplication(
    tx: SqlExecutor,
    scope: RecruitScope,
    applicationId: string,
    options: { lock?: boolean } = {},
  ): Promise<{ id: string; jobId: string; candidateId: string; stageId: string; status: string; accountId: string | null }> {
    const rows = await tx.query<{ id: string; jobId: string; candidateId: string; stageId: string; status: string; accountId: string | null }>(
      `SELECT id, job_id AS "jobId", candidate_id AS "candidateId", stage_id AS "stageId", status, account_id AS "accountId"
         FROM ats_applications WHERE id = $1 AND workspace_id = $2${options.lock ? ' FOR UPDATE' : ''}`,
      [applicationId, scope.workspaceId],
    );
    const row = rows[0];
    if (!row) throw new NotFoundError('Application', applicationId);
    if (!(await this.canSeeApplication(tx, scope, row))) {
      throw new AuthorizationError('RECRUIT_FORBIDDEN', 'You are not on the hiring team for this application');
    }
    return row;
  }

  /** Can change pipeline state for a job: recruiters, or hiring team with WRITE on candidates. */
  async requireJobManager(tx: SqlExecutor, scope: RecruitScope, jobId: string): Promise<void> {
    if (this.isRecruiter(scope)) return;
    if (this.can(scope, RECRUIT_SLUGS.candidates, AccessLevel.WRITE)) {
      const roles = await this.jobRoles(tx, jobId, scope.userId);
      if (roles.some((role) => ['recruiter', 'hiring_manager', 'owner', 'coordinator'].includes(role))) return;
    }
    throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Only the hiring team can change this pipeline');
  }

  pageUrl(scope: Pick<PeopleScope, 'organizationId' | 'workspaceId'>, path: string): string {
    return `/org/${scope.organizationId}/w/${scope.workspaceId}/people/recruiting/${path.replace(/^\//, '')}`;
  }
}
