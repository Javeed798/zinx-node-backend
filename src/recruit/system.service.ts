import { NotFoundError } from '../errors/not-found-error.js';
import type { BackgroundJobRunner, JobRuntimeStats } from '../platform/jobs/background-jobs.js';
import type { JobLeaseStatus, JobLeaseStore } from '../platform/jobs/job-lease.js';
import type { RateLimitStats } from '../platform/ratelimit/rate-limiter.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { Actor } from '../types/actor.js';
import { RECRUIT_SLUGS } from './common.js';
import type { MailOutbox, OutboxStats } from './infra/mail-outbox.js';
import type { WebhookDispatcher, WebhookStats } from './infra/webhook-dispatcher.js';
import type { RecruitAccess } from './recruit-access.js';
import type { CodeRunnerClient } from './runner/runner-client.js';

export type HealthStatus = 'ok' | 'degraded';

export type JobHealth = Pick<JobRuntimeStats, 'name' | 'intervalMs' | 'singleton'> & {
  lastStatus: JobLeaseStatus['lastStatus'] | null;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  lastResult: unknown;
  runCount: number;
  failureCount: number;
  overdue: boolean;
};

export type SystemHealth = {
  status: HealthStatus;
  checkedAt: string;
  issues: string[];
  instance: string;
  jobs: JobHealth[];
  mail: OutboxStats;
  webhooks: WebhookStats | null;
  privacy: PrivacyStats | null;
  rateLimits: RateLimitStats | null;
  codeRunner: { online: boolean; driver: string | null; busy: number; concurrency: number; languages: string[]; lastSeenAt: string | null };
};

/** A job is overdue when it has not finished within 3 intervals (+1 min slack for slow polls). */
export function isJobOverdue(lastFinishedAt: string | null, intervalMs: number, now: number, startedAt?: string | null): boolean {
  const reference = lastFinishedAt ?? startedAt ?? null;
  if (!reference) return false;
  return now - new Date(reference).getTime() > intervalMs * 3 + 60_000;
}

export type PrivacyStats = { pending: number; dueSoon: number; overdue: number; purgeBacklog: number; purgeFailing: number };

export interface RateLimitStatsSource {
  stats(): RateLimitStats;
}

export interface PrivacyStatsSource {
  stats(workspaceId: string): Promise<PrivacyStats>;
}

export function assessHealth(input: {
  jobs: JobHealth[];
  mail: OutboxStats;
  runnerOnline: boolean;
  now: number;
  webhooks?: WebhookStats | null;
  privacy?: PrivacyStats | null;
  rateLimits?: RateLimitStats | null;
}): { status: HealthStatus; issues: string[] } {
  const issues: string[] = [];
  for (const job of input.jobs) {
    if (job.lastStatus === 'failed') issues.push(`Background job "${job.name}" failed on its last run${job.lastError ? `: ${job.lastError}` : ''}`);
    if (job.overdue) issues.push(`Background job "${job.name}" has not run recently`);
  }
  if (input.mail.failed24h > 0) issues.push(`${input.mail.failed24h} email(s) failed permanently in the last 24 hours`);
  if (input.mail.oldestDueAt && input.now - new Date(input.mail.oldestDueAt).getTime() > 5 * 60_000) issues.push('Outgoing email is backing up (oldest due more than 5 minutes ago)');
  const hooks = input.webhooks;
  if (hooks) {
    if (hooks.disabled > 0) issues.push(`${hooks.disabled} webhook endpoint(s) were disabled after repeated failures`);
    if (hooks.failed24h > 0) issues.push(`${hooks.failed24h} webhook deliver${hooks.failed24h === 1 ? 'y' : 'ies'} failed permanently in the last 24 hours`);
    if (hooks.oldestDueAt && input.now - new Date(hooks.oldestDueAt).getTime() > 5 * 60_000) issues.push('Webhook deliveries are backing up (oldest due more than 5 minutes ago)');
  }
  const privacy = input.privacy;
  if (privacy) {
    if (privacy.overdue > 0) issues.push(`${privacy.overdue} privacy request(s) are past their deadline — check the "privacy" background job`);
    if (privacy.dueSoon > 0) issues.push(`${privacy.dueSoon} privacy request(s) are due within 7 days and will be fulfilled automatically if not handled`);
    if (privacy.purgeFailing > 0) issues.push(`${privacy.purgeFailing} erased file(s) could not be deleted from storage after repeated attempts`);
  }
  if (input.rateLimits?.degraded) issues.push('Rate limiting is running per instance because Redis is unreachable; limits are looser across the cluster');
  if (!input.runnerOnline) issues.push('Code runner is offline — coding questions and live code runs are unavailable');
  return { status: issues.length ? 'degraded' : 'ok', issues };
}

export class RecruitSystemService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: RecruitAccess,
    private readonly leases: JobLeaseStore,
    private readonly jobs: BackgroundJobRunner,
    private readonly outbox: MailOutbox,
    private readonly runner: CodeRunnerClient,
    private readonly jobPrefix: string,
    private readonly webhooks: WebhookDispatcher | null = null,
    private readonly privacy: PrivacyStatsSource | null = null,
    private readonly rateLimits: RateLimitStatsSource | null = null,
  ) {}

  async health(actor: Actor, workspaceId: string): Promise<SystemHealth> {
    await this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.READ, 'You cannot view recruiting system health');
    });
    const now = Date.now();
    const [leases, mail, heartbeat, webhooks, privacy] = await Promise.all([
      this.leases.list().catch(() => [] as JobLeaseStatus[]),
      this.outbox.stats(workspaceId),
      this.runner.status(),
      this.webhooks ? this.webhooks.stats(workspaceId).catch(() => null) : Promise.resolve(null),
      this.privacy ? this.privacy.stats(workspaceId).catch(() => null) : Promise.resolve(null),
    ]);
    const byName = new Map(leases.map((l) => [l.name, l]));
    const jobs: JobHealth[] = this.jobs
      .stats()
      .filter((s) => s.name.startsWith(this.jobPrefix))
      .map((local) => {
        const lease = byName.get(local.name);
        const lastFinishedAt = lease?.lastFinishedAt ?? null;
        const lastStartedAt = lease?.lastStartedAt ?? local.lastRunAt;
        return {
          name: local.name,
          intervalMs: local.intervalMs,
          singleton: local.singleton,
          lastStatus: lease?.lastStatus ?? (local.lastRunAt ? (local.lastError ? 'failed' : 'ok') : null),
          lastStartedAt,
          lastFinishedAt: lastFinishedAt ?? (local.singleton ? null : local.lastRunAt),
          lastDurationMs: lease?.lastDurationMs ?? local.lastDurationMs,
          lastError: lease?.lastError ?? local.lastError,
          lastResult: lease?.lastResult ?? null,
          runCount: lease?.runCount ?? local.runs,
          failureCount: lease?.failureCount ?? local.failures,
          overdue: local.singleton ? isJobOverdue(lastFinishedAt, local.intervalMs, now, lastStartedAt) : false,
        };
      });
    const runnerOnline = Boolean(heartbeat && now - heartbeat.at < 30_000);
    const rateLimits = this.rateLimits?.stats() ?? null;
    const { status, issues } = assessHealth({ jobs, mail, runnerOnline, now, webhooks, privacy, rateLimits });
    return {
      status,
      issues,
      checkedAt: new Date(now).toISOString(),
      instance: this.jobs.owner,
      jobs,
      mail,
      webhooks,
      privacy,
      rateLimits,
      codeRunner: {
        online: runnerOnline,
        driver: heartbeat?.driver ?? null,
        busy: heartbeat?.busy ?? 0,
        concurrency: heartbeat?.concurrency ?? 0,
        languages: heartbeat?.languages ?? [],
        lastSeenAt: heartbeat ? new Date(heartbeat.at).toISOString() : null,
      },
    };
  }

  /** Runs a job on demand (still lease-protected), for operators. */
  async runJob(actor: Actor, workspaceId: string, name: string): Promise<{ ran: boolean }> {
    await this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.settings);
      this.access.require(scope, RECRUIT_SLUGS.settings, AccessLevel.UPDATE, 'You cannot run recruiting jobs');
    });
    if (!name.startsWith(this.jobPrefix) || !this.jobs.stats().some((j) => j.name === name)) throw new NotFoundError('Job', name);
    return { ran: await this.jobs.runNow(name) };
  }
}
