import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { Actor } from '../../types/actor.js';
import { percent } from '../analytics/metrics.js';
import { renderTabular, type TabularFile } from '../analytics/tabular-export.js';
import { audit, RECRUIT_SLUGS } from '../common.js';
import type { RecruitAccess, RecruitScope } from '../recruit-access.js';
import * as q from './assessment-analytics.queries.js';
import { ASSESSMENT_METRIC_DEFINITIONS, ITEM_FLAG_LABELS } from './assessment-metric-definitions.js';
import { type AssessmentFacts, buildAssessmentReport, buildAttemptReport } from './assessment-report.js';

export type AssessmentAnalyticsFilter = { from?: string; to?: string; jobId?: string };

const S = RECRUIT_SLUGS.assessments;

/**
 * Assessment analytics: a workspace overview, a quality report per assessment (completion,
 * score spread, item analysis, reliability, outcomes) and a performance report per attempt.
 * Access follows the attempts list: assessment READ, limited to the jobs the person can see.
 */
export class AssessmentAnalyticsService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string, f: AssessmentAnalyticsFilter) {
    return this.sql.read(async (tx) => {
      const { filter } = await this.filter(tx, actor, workspaceId, f);
      const rows = await q.overview(tx, filter);
      return {
        definitions: ASSESSMENT_METRIC_DEFINITIONS,
        items: rows.map((r) => ({
          assessmentId: r.assessmentId,
          name: r.name,
          kind: r.kind,
          status: r.status,
          passScorePct: r.passScorePct,
          invited: r.invited,
          completed: r.completed,
          graded: r.graded,
          awaitingReview: r.awaitingReview,
          open: r.open,
          completionRate: percent(r.completed, r.invited),
          abandonRate: percent(r.neverStarted + r.abandoned, r.invited),
          medianMinutes: r.medianMinutes === null ? null : Math.round(r.medianMinutes),
          avgScore: r.avgScore === null ? null : Math.round(r.avgScore * 10) / 10,
          medianScore: r.medianScore === null ? null : Math.round(r.medianScore * 10) / 10,
          passRate: percent(r.passed, r.graded),
        })),
      };
    });
  }

  async report(actor: Actor, workspaceId: string, assessmentId: string, f: AssessmentAnalyticsFilter) {
    return (await this.load(actor, workspaceId, assessmentId, f)).report;
  }

  /** The report and the attempts behind it, read in one transaction so an export matches its own summary. */
  private async load(actor: Actor, workspaceId: string, assessmentId: string, f: AssessmentAnalyticsFilter) {
    return this.sql.read(async (tx) => {
      const assessment = await this.assessment(tx, workspaceId, assessmentId);
      const { filter } = await this.filter(tx, actor, workspaceId, f, assessmentId);
      const funnel = await q.funnel(tx, filter);
      const attempts = await q.gradedAttempts(tx, filter);
      const ids = [...new Set(attempts.flatMap((a) => a.breakdown.map((b) => b.questionId)))];
      const questions = await q.questionFacts(tx, workspaceId, ids);
      const report = {
        range: { from: f.from ?? null, to: f.to ?? null },
        definitions: ASSESSMENT_METRIC_DEFINITIONS,
        flagLabels: ITEM_FLAG_LABELS,
        ...buildAssessmentReport(assessment, funnel, attempts, questions, attempts.length >= q.MAX_ANALYSED_ATTEMPTS),
      };
      return { report, attempts };
    });
  }

  /** One candidate's graded attempt against every other graded attempt at the same assessment. */
  async attemptReport(actor: Actor, workspaceId: string, inviteId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.scope(tx, actor, workspaceId);
      const [invite] = await tx.query<{ assessmentId: string; applicationId: string | null; status: string }>(
        `SELECT assessment_id AS "assessmentId", application_id AS "applicationId", status FROM ats_assessment_invites WHERE id = $1 AND workspace_id = $2`,
        [inviteId, workspaceId],
      );
      if (!invite) throw new NotFoundError('Assessment invite', inviteId);
      if (invite.applicationId) await this.access.requireApplication(tx, scope, invite.applicationId);
      else if (!this.access.isRecruiter(scope)) throw new AuthorizationError('RECRUIT_FORBIDDEN', 'You cannot view this attempt');
      if (invite.status !== 'graded') throw new ConflictError('ATTEMPT_NOT_GRADED', 'The report is available once the attempt is fully graded');
      const assessment = await this.assessment(tx, workspaceId, invite.assessmentId);
      // The cohort is workspace-wide on purpose: only aggregates of other attempts are returned.
      const all = await q.gradedAttempts(tx, { where: 'i.workspace_id = $1 AND i.assessment_id = $2', params: [workspaceId, invite.assessmentId] });
      const mine = all.find((a) => a.id === inviteId) ?? (await q.gradedAttempts(tx, { where: 'i.id = $1', params: [inviteId] }, 1))[0];
      if (!mine) throw new NotFoundError('Assessment invite', inviteId);
      return { definitions: ASSESSMENT_METRIC_DEFINITIONS, ...buildAttemptReport(assessment, mine, all.filter((a) => a.id !== inviteId)) };
    });
  }

  async export(actor: Actor, workspaceId: string, assessmentId: string, f: AssessmentAnalyticsFilter & { format: 'csv' | 'xlsx'; sheet: 'attempts' | 'items' }): Promise<TabularFile> {
    const { report, attempts } = await this.load(actor, workspaceId, assessmentId, f);
    const attemptSheet = {
      name: 'Attempts',
      headers: ['Candidate', 'Job', 'Submitted', 'Minutes', 'Score', 'Max', 'Score %', 'Passed', 'Tab switches', 'Pastes', 'Application status'],
      rows: attempts.map((a) => [
        a.candidateName,
        a.jobTitle ?? '',
        a.submittedAt ? new Date(a.submittedAt).toISOString().slice(0, 16).replace('T', ' ') : '',
        a.minutes === null ? '' : Math.round(a.minutes),
        a.score,
        a.max,
        a.pct,
        a.pct >= report.assessment.passScorePct ? 'yes' : 'no',
        a.tabSwitches,
        a.pastes,
        a.outcome ?? '',
      ]),
    };
    const itemSheet = {
      name: 'Questions',
      headers: ['Question', 'Type', 'Section', 'Points', 'Attempts', 'Answered %', 'Difficulty (p)', 'Discrimination (D)', 'Item-rest r', 'Flags'],
      rows: report.items.map((i) => [
        i.title,
        i.type,
        i.section,
        i.points,
        i.stats.n,
        i.stats.answeredRate === null ? '' : Math.round(i.stats.answeredRate * 100),
        i.stats.difficulty ?? '',
        i.stats.discrimination ?? '',
        i.stats.itemRest ?? '',
        i.stats.flags.map((fl) => ITEM_FLAG_LABELS[fl]).join('; '),
      ]),
    };
    await this.sql.run((tx) =>
      audit(tx, {
        workspaceId,
        actor: { type: 'user', id: actor.userId },
        entity: 'assessment',
        entityId: assessmentId,
        action: 'analytics_exported',
        data: { format: f.format, sheet: f.sheet, attempts: attempts.length },
      }),
    );
    const slug = report.assessment.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'assessment';
    const sheets = f.format === 'csv' && f.sheet === 'items' ? [itemSheet] : [attemptSheet, itemSheet];
    return renderTabular(f.format, `assessment-${slug}-${f.format === 'csv' ? f.sheet : 'report'}`, sheets);
  }

  private async scope(tx: SqlExecutor, actor: Actor, workspaceId: string): Promise<RecruitScope> {
    const scope = await this.access.scope(tx, actor, workspaceId, S);
    this.access.require(scope, S, AccessLevel.READ);
    return scope;
  }

  private async filter(tx: SqlExecutor, actor: Actor, workspaceId: string, f: AssessmentAnalyticsFilter, assessmentId?: string): Promise<{ scope: RecruitScope; filter: q.InviteFilter }> {
    const scope = await this.scope(tx, actor, workspaceId);
    const where = ['i.workspace_id = $1'];
    const params: unknown[] = [workspaceId];
    const add = (clause: string, value: unknown) => {
      params.push(value);
      where.push(clause.replace('$?', `$${params.length}`));
    };
    if (assessmentId) add('i.assessment_id = $?', assessmentId);
    if (f.from) add('i.created_at >= $?::date', f.from);
    if (f.to) add(`i.created_at < $?::date + 1`, f.to);
    if (f.jobId) add('ap.job_id = $?', f.jobId);
    const jobs = await this.access.visibleJobIds(tx, scope);
    if (jobs !== null) add('ap.job_id = ANY($?::uuid[])', jobs);
    return { scope, filter: { where: where.join(' AND '), params } };
  }

  private async assessment(tx: SqlExecutor, workspaceId: string, id: string): Promise<AssessmentFacts> {
    const [row] = await tx.query<AssessmentFacts>(
      `SELECT id, name, kind, duration_minutes AS "durationMinutes", pass_score_pct AS "passScorePct", randomize, pick_count AS "pickCount", items
         FROM ats_assessments WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [id, workspaceId],
    );
    if (!row) throw new NotFoundError('Assessment', id);
    return row;
  }
}
