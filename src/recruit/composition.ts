import { Router } from 'express';
import type { Server as IoServer } from 'socket.io';

import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { Mailer } from '../ports/mailer.port.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { PermissionService } from '../rbac/permission-service.js';
import type { EmployeeService } from '../services/people/employee.service.js';
import type { PeopleFileStore } from '../services/people/file-store.js';
import type { PeopleAccess } from '../services/people/people-access.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';
import type { ObjectStore } from '../storage/object-store.js';
import type { Actor } from '../types/actor.js';
import { ApplicationsService } from './applications.service.js';
import { AssessmentAttemptsService } from './assessments/attempts.service.js';
import { IntegrityAnalysisService } from './assessments/integrity-analysis.service.js';
import { LiveProctoringService } from './assessments/live-proctoring.service.js';
import { ProctoringService } from './assessments/proctoring.service.js';
import { CodeExecutionService } from './assessments/code-execution.service.js';
import { QuestionBankService } from './assessments/question-bank.service.js';
import { createAssessmentsPublicRouter, createAssessmentsRouter } from './routes/assessments.routes.js';
import { CodeRunnerClient } from './runner/runner-client.js';
import { CandidateAuthService } from './careers/candidate-auth.service.js';
import { CareersService } from './careers/careers.service.js';
import { CandidatePortalService } from './careers/portal.service.js';
import { createCareersRouter } from './routes/careers.routes.js';
import { CandidatesService } from './candidates.service.js';
import { RecruitComms } from './comms.service.js';
import { JobsService } from './jobs.service.js';
import { RecruitAccess } from './recruit-access.js';
import { createRecruitCoreRouter } from './routes/core.routes.js';
import { createSchedulingPublicRouter, createSchedulingRouter } from './routes/scheduling.routes.js';
import { attachInterviewRoom, type InterviewRoomGateway } from './room/room.gateway.js';
import { LocalRoomOwnership, RedisRoomOwnership } from './room/room-ownership.js';
import { RoomFilesService } from './room/room-files.service.js';
import { AssessmentAnalyticsService } from './assessments/assessment-analytics.service.js';
import { InterviewRoomService } from './room/room.service.js';
import { createRoomPublicRouter, createRoomRouter } from './routes/room.routes.js';
import { RoomTokens } from './scheduling/room-token.js';
import { SchedulingService } from './scheduling/scheduling.service.js';
import { RecruitSettingsService } from './settings.service.js';
import { RecruitAnalyticsService } from './analytics.service.js';
import { CommsLogService } from './comms-log.service.js';
import { FeedbackService } from './feedback.service.js';
import { OffersService } from './offers.service.js';
import { createHiringRouter, createOffersPublicRouter } from './routes/hiring.routes.js';
import { BackgroundJobRunner } from '../platform/jobs/background-jobs.js';
import { type JobLeaseStore, PgJobLeaseStore } from '../platform/jobs/job-lease.js';
import { MailOutbox } from './infra/mail-outbox.js';
import { createSystemRouter } from './routes/system.routes.js';
import { RecruitSystemService } from './system.service.js';
import { SecretBox } from './infra/secret-box.js';
import { WebhookDispatcher } from './infra/webhook-dispatcher.js';
import { HttpWebhookTransport, type UrlPolicy } from './infra/webhook-transport.js';
import { createWebhooksRouter } from './routes/webhooks.routes.js';
import { RecruitWebhooksService } from './webhooks.service.js';
import { idempotency } from '../platform/http/idempotency.js';
import { rateKeys, rateLimit } from '../platform/http/rate-limit.js';
import type { Metrics } from '../platform/observability/metrics.js';
import { MemoryRateLimiter, ObservedRateLimiter, RedisRateLimiter } from '../platform/ratelimit/rate-limiter.js';
import { RECRUIT_RATE_POLICIES as P } from './http/rate-policies.js';
import { PgIdempotencyStore } from '../platform/http/idempotency-store.js';
import { RecruitPrivacyService } from './privacy/privacy.service.js';
import { StoragePurgeQueue } from './privacy/storage-purge.js';
import { createPortalPrivacyRouter, createPrivacyRouter } from './routes/privacy.routes.js';
import type { CalendarProvider } from './calendar/calendar-provider.js';
import { CalendarSyncService } from './calendar/calendar-sync.service.js';
import { calendarProvidersFromEnv } from './calendar/providers.js';
import { createCalendarCallbackRouter, createCalendarRouter } from './routes/calendar.routes.js';
import { CandidatePhoneService } from './messaging/candidate-phone.service.js';
import type { TextChannel } from './messaging/text-channel.js';
import { TextOutbox } from './messaging/text-outbox.js';
import { textChannelFromEnv } from './messaging/twilio-sms.channel.js';
import { createPortalPhoneRouter, createTextWebhookRouter } from './routes/messaging.routes.js';
import { BlindReview } from './programs/blind-review.js';
import { ChecksService } from './programs/checks.service.js';
import { DiversityService } from './programs/diversity.service.js';
import { LinkSigner } from './programs/link-signer.js';
import { MailTracking } from './programs/mail-tracking.js';
import { ProgramsSettingsService } from './programs/programs-settings.service.js';
import { ReferralsService } from './programs/referrals.service.js';
import { RequisitionsService } from './programs/requisitions.service.js';
import { SlaService } from './programs/sla.service.js';
import { SurveysService } from './programs/surveys.service.js';
import { TalentService } from './programs/talent.service.js';
import { TrackingService } from './programs/tracking.service.js';
import { createPortalSelfIdRouter, createProgramsPublicRouter, createProgramsRouter } from './routes/programs.routes.js';
import { AutomationsService } from './ops/automations.service.js';
import { RecruiterDeskService } from './ops/desk.service.js';
import { LiveInterviewsService } from './ops/live.service.js';
import { InterviewPanelService } from './ops/panel.service.js';
import { createOpsPublicRouter, createOpsRouter } from './routes/ops.routes.js';

export type RecruitDeps = {
  sql: UnitOfWork;
  permit: RequirePermissionFactory;
  permissions: PermissionService;
  people: PeopleAccess;
  notifier: PeopleNotifier;
  files: PeopleFileStore;
  mailer: Mailer;
  config: AppConfig;
  logger: Logger;
  employees: EmployeeService;
  objects?: ObjectStore | null;
  /** External calendar adapters; defaults to the providers configured in the environment. */
  calendarProviders?: CalendarProvider[];
  /** Text-message channel; defaults to `SMS_PROVIDER` from the environment (null: texting off). */
  textChannel?: TextChannel | null;
  /** Cluster leases for singleton jobs; defaults to Postgres. */
  leases?: JobLeaseStore;
};

export type PublicMount = { path: string; router: Router };

export type RecruitModule = {
  /** Routers mounted under `/api/v1/workspaces/:workspaceId/people` (auth applied by PeopleRoutes). */
  peopleRouters: Router[];
  /** Routers mounted at the app root without staff auth (careers site, candidate portal). */
  publicMounts: PublicMount[];
  attachRealtime(io: IoServer, authenticate: (token: string) => Promise<Actor>): void;
  start(): void;
  stop(): Promise<void>;
  /** Registers recruiting metrics (job runs, queue depths, rate-limit and idempotency outcomes). */
  instrument(metrics: Metrics): void;
};

const JOB_PREFIX = 'recruit.';
const MINUTE = 60_000;

export function createRecruitModule(deps: RecruitDeps): RecruitModule {
  const access = new RecruitAccess(deps.people, deps.permissions, deps.sql);
  const outbox = new MailOutbox(deps.sql, deps.mailer, deps.logger);
  const apiPublicUrl = process.env.API_PUBLIC_URL?.trim() || `http://localhost:${deps.config.port}`;
  const textChannel = deps.textChannel === undefined ? textChannelFromEnv(deps.logger, deps.config.isProduction) : deps.textChannel;
  const texts = textChannel
    ? new TextOutbox(deps.sql, textChannel, deps.logger, {
        // Receipts need a public URL the provider can reach (and signs against).
        statusCallbackUrl: textChannel.supportsReceipts && process.env.API_PUBLIC_URL ? `${apiPublicUrl.replace(/\/$/, '')}/api/v1/integrations/messaging/twilio/status` : null,
      })
    : null;
  // Signs unsubscribe and email-tracking links; set RECRUIT_SECRETS_KEY to rotate independently of JWTs.
  const linkSigner = new LinkSigner(process.env.RECRUIT_SECRETS_KEY?.trim() || `${deps.config.jwtAccessSecret}:links:v1`);
  const mailTracking = new MailTracking(linkSigner, apiPublicUrl);
  const comms = new RecruitComms(outbox, deps.config.frontendUrl, texts, mailTracking);
  const phones = new CandidatePhoneService(deps.sql, texts, process.env.RECRUIT_SECRETS_KEY?.trim() || `${deps.config.jwtAccessSecret}:sms-codes:v1`);
  // Set by `instrument`; hooks read it lazily so metrics can be attached after construction.
  let metrics: Metrics | null = null;
  // RATE_LIMIT_BACKEND=memory opts out of Redis (single instance); limits are then per process.
  const onLimited = (policy: string) => metrics?.onRateLimited(policy);
  const limiter =
    process.env.RATE_LIMIT_BACKEND === 'memory'
      ? new ObservedRateLimiter(new MemoryRateLimiter(), 'memory', Date.now, onLimited)
      : new ObservedRateLimiter(new RedisRateLimiter(deps.config.redisUrl, new MemoryRateLimiter(), deps.logger), 'redis', Date.now, onLimited);
  const careersLimits = {
    auth: rateLimit(limiter, { policy: P.auth, key: rateKeys.ip }),
    loginPerEmail: rateLimit(limiter, { policy: P.loginPerEmail, key: rateKeys.bodyField('email') }),
    mail: rateLimit(limiter, { policy: P.mail, key: rateKeys.ip }),
    search: rateLimit(limiter, { policy: P.search, key: rateKeys.ip }),
    apply: rateLimit(limiter, { policy: P.apply, key: rateKeys.candidate }),
    upload: rateLimit(limiter, { policy: P.upload, key: rateKeys.candidate }),
  };
  const idempotencyStore = new PgIdempotencyStore(deps.sql);
  const idempotent = idempotency({ store: idempotencyStore, logger: deps.logger, onOutcome: (outcome) => metrics?.onIdempotency(outcome) });
  const storagePurge = new StoragePurgeQueue(deps.sql, deps.files, deps.logger);
  const privacy = new RecruitPrivacyService(deps.sql, access, storagePurge, deps.logger);
  const blind = new BlindReview(deps.sql, access);
  const jobs = new JobsService(deps.sql, access, blind);
  const applications = new ApplicationsService(deps.sql, access, comms, deps.notifier, blind);
  const candidates = new CandidatesService(deps.sql, access, deps.files, comms, deps.logger, privacy, blind);
  const settings = new RecruitSettingsService(deps.sql, access);

  const candidateAuth = new CandidateAuthService(deps.sql, outbox, deps.config, deps.logger, (accountId) => privacy.deleteAccount(accountId));
  const careers = new CareersService(deps.sql);
  const referrals = new ReferralsService(deps.sql, access, comms, deps.notifier, deps.config.frontendUrl);
  const tracking = new TrackingService(deps.sql, access, mailTracking, referrals);
  // Tracking first: it records first-touch attribution, which a referral link then overrides.
  const portal = new CandidatePortalService(deps.sql, deps.files, comms, deps.notifier, careers, deps.logger, deps.config.frontendUrl, [tracking.applyHook, referrals.applyHook]);
  const programs = {
    settings: new ProgramsSettingsService(deps.sql, access),
    requisitions: new RequisitionsService(deps.sql, access, deps.notifier),
    referrals,
    talent: new TalentService(deps.sql, access, comms, linkSigner, deps.logger),
    sla: new SlaService(deps.sql, access, deps.notifier, deps.logger),
    surveys: new SurveysService(deps.sql, access, comms, deps.logger),
    diversity: new DiversityService(deps.sql, access),
    checks: new ChecksService(deps.sql, access, comms, deps.notifier),
    blind,
    tracking,
  };

  const roomTokens = new RoomTokens(deps.config);
  const scheduling = new SchedulingService(deps.sql, access, comms, deps.notifier, roomTokens, deps.config, deps.logger);

  const runner = new CodeRunnerClient(deps.config.redisUrl, deps.logger);
  const code = new CodeExecutionService(deps.sql, runner);
  const bank = new QuestionBankService(deps.sql, access, code);
  const assessmentAnalytics = new AssessmentAnalyticsService(deps.sql, access);
  const attempts = new AssessmentAttemptsService(deps.sql, access, comms, deps.notifier, deps.files, code, deps.logger);
  const liveProctoring = new LiveProctoringService(deps.sql, attempts, access);
  const integrityAnalysis = new IntegrityAnalysisService(deps.sql, attempts, access);
  const proctoring = new ProctoringService(deps.sql, attempts, deps.files, storagePurge, deps.logger, liveProctoring, integrityAnalysis);

  const room = new InterviewRoomService(deps.sql, access, roomTokens, code, deps.objects ?? null, deps.logger);
  const roomFiles = new RoomFilesService(deps.sql, deps.files, storagePurge, deps.logger);

  const feedback = new FeedbackService(deps.sql, access, deps.notifier, deps.logger);
  const offers = new OffersService(deps.sql, access, comms, deps.notifier, deps.employees, deps.logger);
  const commsLog = new CommsLogService(deps.sql, access, comms);
  const analytics = new RecruitAnalyticsService(deps.sql, access);
  const ops = {
    live: new LiveInterviewsService(deps.sql, access, scheduling, comms),
    panel: new InterviewPanelService(deps.sql, access, deps.notifier),
    automations: new AutomationsService(deps.sql, access, deps.notifier, attempts, scheduling, programs.talent, deps.logger),
    desk: new RecruiterDeskService(deps.sql, access, deps.notifier, jobs, comms),
  };

  // Production only delivers to public https endpoints; development may target local receivers.
  const urlPolicy: UrlPolicy = {
    allowHttp: !deps.config.isProduction,
    allowPrivate: !deps.config.isProduction || process.env.RECRUIT_WEBHOOKS_ALLOW_PRIVATE === 'true',
  };
  const secrets = new SecretBox(deps.config);
  const dispatcher = new WebhookDispatcher(deps.sql, new HttpWebhookTransport(urlPolicy), secrets, deps.logger);
  const webhooks = new RecruitWebhooksService(deps.sql, access, dispatcher, secrets, urlPolicy);

  const calendar = new CalendarSyncService(deps.sql, access, deps.calendarProviders ?? calendarProvidersFromEnv(), secrets, deps.logger, {
    apiPublicUrl,
    frontendUrl: deps.config.frontendUrl,
  });

  const leases = deps.leases ?? new PgJobLeaseStore(deps.sql);
  const jobsRunner = new BackgroundJobRunner(leases, deps.logger);
  const job = (name: string, intervalMs: number, run: () => Promise<unknown>, extra: { singleton?: boolean; timeoutMs?: number } = {}) =>
    jobsRunner.register({ name: `${JOB_PREFIX}${name}`, intervalMs, run, ...extra });
  // Concurrency-safe (SKIP LOCKED claims), so every instance drains; the rest are cluster singletons.
  job('mail-outbox', 10_000, () => outbox.drain(), { singleton: false, timeoutMs: 5 * MINUTE });
  job('mail-retention', 24 * 60 * MINUTE, () => outbox.purge(30));
  job('webhooks', 5_000, () => dispatcher.run(), { singleton: false, timeoutMs: 5 * MINUTE });
  job('webhook-retention', 24 * 60 * MINUTE, () => dispatcher.purge(30));
  job('idempotency-retention', 60 * MINUTE, () => idempotencyStore.purge());
  job('jobs-publishing', MINUTE, () => jobs.tick());
  job('job-alerts', 5 * MINUTE, () => portal.alertsTick());
  job('interview-reminders', MINUTE, () => scheduling.remindersTick());
  job('assessments', MINUTE, () => attempts.tick());
  job('proctoring-retention', 60 * MINUTE, () => proctoring.retentionTick());
  job('recording-retention', 60 * MINUTE, () => room.retentionTick(), { timeoutMs: 30 * MINUTE });
  job('room-file-staging', 15 * MINUTE, () => roomFiles.purgeStaged());
  job('feedback-reminders', 15 * MINUTE, () => feedback.remindersTick());
  job('offer-expiry', 60 * MINUTE, () => offers.expireTick());
  job('privacy', 15 * MINUTE, () => privacy.tick(), { timeoutMs: 10 * MINUTE });
  job('nurture', 5 * MINUTE, () => programs.talent.tick(), { timeoutMs: 10 * MINUTE });
  job('smart-pools', 24 * 60 * MINUTE, () => programs.talent.refreshSmartPools(), { timeoutMs: 30 * MINUTE });
  job('sla', 5 * MINUTE, () => programs.sla.tick(), { timeoutMs: 10 * MINUTE });
  job('surveys', 15 * MINUTE, () => programs.surveys.tick());
  job('checks-expiry', 60 * MINUTE, () => programs.checks.tick());
  job('referral-bonus', 60 * MINUTE, () => programs.referrals.bonusTick());
  job('requisition-fill', 15 * MINUTE, () => programs.requisitions.fillTick());
  job('automations', 30_000, () => ops.automations.tick(), { timeoutMs: 10 * MINUTE });
  // SKIP LOCKED claims per connection, so every instance can sync in parallel.
  job('calendar-sync', 30_000, () => calendar.tick(), { singleton: false, timeoutMs: 10 * MINUTE });
  if (texts) {
    job('text-outbox', 10_000, () => texts.drain(), { singleton: false, timeoutMs: 5 * MINUTE });
    job('text-retention', 24 * 60 * MINUTE, () => texts.purge(30));
  }
  const system = new RecruitSystemService(deps.sql, access, leases, jobsRunner, outbox, runner, JOB_PREFIX, dispatcher, privacy, limiter);

  const peopleRouters: Router[] = [
    createRecruitCoreRouter({ permit: deps.permit, files: deps.files, jobs, applications, candidates, settings, idempotent }),
    createSchedulingRouter({ permit: deps.permit, scheduling }),
    createAssessmentsRouter({ permit: deps.permit, bank, attempts, code, analytics: assessmentAnalytics, proctoring, live: liveProctoring }),
    createRoomRouter({ permit: deps.permit, room, files: { service: roomFiles, upload: deps.files.single } }),
    createHiringRouter({ permit: deps.permit, feedback, offers, commsLog, analytics, idempotent }),
    createSystemRouter({ permit: deps.permit, system }),
    createWebhooksRouter({ permit: deps.permit, webhooks }),
    createPrivacyRouter({ permit: deps.permit, privacy }),
    createCalendarRouter({ permit: deps.permit, calendar }),
    createProgramsRouter({ permit: deps.permit, ...programs }),
    createOpsRouter({ permit: deps.permit, ...ops }),
  ];
  const publicMounts: PublicMount[] = [
    // First, so the ceiling applies once per request before any careers router runs.
    { path: '/api/v1/careers', router: Router().use(rateLimit(limiter, { policy: P.careersPublic, key: rateKeys.ip })) },
    { path: '/api/v1/integrations/calendar', router: createCalendarCallbackRouter({ calendar }) },
    ...(texts ? [{ path: '/api/v1/integrations/messaging', router: createTextWebhookRouter({ texts, apiPublicUrl }) }] : []),
    { path: '/api/v1/careers', router: createSchedulingPublicRouter({ scheduling, auth: candidateAuth }) },
    {
      path: '/api/v1/careers',
      router: createAssessmentsPublicRouter({
        attempts,
        auth: candidateAuth,
        files: deps.files,
        code,
        idempotent,
        proctoring,
        snapshotLimit: rateLimit(limiter, { policy: P.proctorSnapshot, key: (req) => rateKeys.param('token')(req) ?? rateKeys.param('id')(req) }),
        live: liveProctoring,
        heartbeatLimit: rateLimit(limiter, { policy: P.proctorHeartbeat, key: (req) => rateKeys.param('token')(req) ?? rateKeys.param('id')(req) }),
      }),
    },
    {
      path: '/api/v1/careers',
      router: createRoomPublicRouter({
        room,
        files: { service: roomFiles, upload: deps.files.single, uploadLimit: rateLimit(limiter, { policy: P.roomUpload, key: rateKeys.ip }) },
      }),
    },
    { path: '/api/v1/careers', router: createOffersPublicRouter({ offers, auth: candidateAuth, idempotent }) },
    {
      path: '/api/v1/careers',
      router: createOpsPublicRouter({ live: ops.live, desk: ops.desk, formLimit: rateLimit(limiter, { policy: P.tokenForms, key: rateKeys.ip }) }),
    },
    {
      path: '/api/v1/careers',
      router: createProgramsPublicRouter({
        ...programs,
        trackLimit: rateLimit(limiter, { policy: P.careersTrack, key: rateKeys.ip }),
        formLimit: rateLimit(limiter, { policy: P.tokenForms, key: rateKeys.ip }),
      }),
    },
    {
      path: '/api/v1/careers',
      router: createCareersRouter({
        auth: candidateAuth,
        careers,
        portal,
        files: deps.files,
        meRouters: [
          Router().use('/privacy/export', rateLimit(limiter, { policy: P.dataExport, key: rateKeys.candidate })),
          createPortalPrivacyRouter({ privacy }),
          createPortalPhoneRouter({ phones, codeLimit: rateLimit(limiter, { policy: P.phoneCode, key: rateKeys.ip }) }),
          createPortalSelfIdRouter({ diversity: programs.diversity }),
        ],
        idempotent,
        limits: careersLimits,
      }),
    },
  ];
  let roomGateway: InterviewRoomGateway | null = null;
  return {
    peopleRouters,
    publicMounts,
    attachRealtime(io, authenticate) {
      // INTERVIEW_ROOM_OWNERSHIP=local opts out for single-instance deployments without Redis.
      const ownership =
        process.env.INTERVIEW_ROOM_OWNERSHIP === 'local' ? new LocalRoomOwnership() : new RedisRoomOwnership(deps.config.redisUrl, jobsRunner.owner, deps.logger);
      roomGateway = attachInterviewRoom(io, { room, files: roomFiles, authenticate, logger: deps.logger, ownership });
      ops.live.bindPresence(roomGateway);
    },
    start() {
      jobsRunner.start();
    },
    instrument(m) {
      metrics = m;
      const jobs = () => jobsRunner.stats().filter((s) => s.name.startsWith(JOB_PREFIX));
      m.gauge('recruit_job_runs', 'Background job runs on this instance', () => jobs().map((j) => ({ labels: { job: j.name }, value: j.runs })), ['job']);
      m.gauge('recruit_job_failures', 'Background job failures on this instance', () => jobs().map((j) => ({ labels: { job: j.name }, value: j.failures })), ['job']);
      m.gauge('recruit_job_last_duration_seconds', 'Duration of the last run', () => jobs().filter((j) => j.lastDurationMs !== null).map((j) => ({ labels: { job: j.name }, value: (j.lastDurationMs ?? 0) / 1000 })), ['job']);
      // Queue depths are cluster-wide (read from Postgres); aggregate with max(), not sum(), across instances.
      m.gauge('recruit_mail_outbox', 'Mail outbox by state (cluster-wide)', async () => {
        const s = await outbox.stats(null);
        return (['pending', 'scheduled', 'sending', 'failed24h'] as const).map((state) => ({ labels: { state }, value: s[state] }));
      }, ['state']);
      m.gauge('recruit_mail_outbox_oldest_due_seconds', 'Age of the oldest due email (cluster-wide)', async () => {
        const s = await outbox.stats(null);
        return s.oldestDueAt ? Math.max(0, (Date.now() - new Date(s.oldestDueAt).getTime()) / 1000) : 0;
      });
      m.gauge('recruit_webhook_deliveries', 'Webhook deliveries by state (cluster-wide)', async () => {
        const s = await dispatcher.stats(null);
        return (['pending', 'failed24h', 'undispatched', 'disabled'] as const).map((state) => ({ labels: { state }, value: s[state] }));
      }, ['state']);
      if (texts) {
        m.gauge('recruit_text_outbox', 'Text message outbox by state (cluster-wide)', async () => {
          const s = await texts.stats();
          return (['pending', 'scheduled', 'failed24h', 'undelivered24h', 'delivered24h'] as const).map((state) => ({ labels: { state }, value: s[state] }));
        }, ['state']);
      }
      m.gauge('recruit_calendar_connections', 'Calendar connections by health (cluster-wide)', async () => {
        const s = await calendar.stats();
        return [
          { labels: { state: 'active' }, value: s.active },
          { labels: { state: 'failing' }, value: s.failing },
          { labels: { state: 'reauth_required' }, value: s.reauthRequired },
        ];
      }, ['state']);
      m.gauge('rate_limit_degraded', '1 while rate limits run per instance because Redis is unreachable', () => (limiter.stats().degraded ? 1 : 0));
    },
    async stop() {
      await Promise.all([roomGateway?.shutdown().catch((err: unknown) => deps.logger.error({ err }, 'interview room shutdown failed')), jobsRunner.stop(6_000)]);
      runner.stop();
      await limiter.close();
    },
  };
}
