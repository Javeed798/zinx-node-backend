# Holqen Recruiting Platform — Design & Build Checklist

Job Marketplace + Applicant Tracking System + Interview Scheduling + Live Video & Coding Interviews,
built as an **extension of the existing Holqen HRMS** (People module). Nothing existing is removed.

## 1. Guiding decisions

| Concern | Decision |
| --- | --- |
| Product surface | Lives inside the existing **HR → Recruitment** sidebar group (`people.recruit`). Same shell, nav, design system (`components/people/kit`, shadcn ui). |
| Workforce auth | Existing JWT sessions + `PeopleAccess` scope + `permit.require(<slug>, level)` RBAC gates. |
| Candidate auth | Separate **candidate identity** (`ats_candidate_accounts`) with its own JWT audience (`zinx-candidate`). Candidates are marketplace users across all organizations and never become `core_users` until hired. |
| Tenancy | Every ATS row carries `workspace_id` (and `organization_id` where useful). All internal queries filter by workspace; candidate queries filter by `account_id`. |
| Persistence | Raw SQL through the existing `UnitOfWork` / `SqlExecutor`, one additive migration `1740000013800-recruiting-platform`. Legacy `peo_job_postings` / `peo_candidates` tables and pages stay untouched. |
| Files | `PeopleFileStore` (local / MinIO object store) so resumes are byte-compatible with HRMS documents when a candidate is hired. |
| Notifications | Workforce: existing `PeopleNotifier` (`peo_notifications` + SSE). Candidates: `ats_candidate_notifications`. Email: existing `Mailer` port (extended with optional HTML + ICS attachments). |
| Realtime | `/interview` socket.io namespace on the existing realtime server: WebRTC signaling (mesh, SFU-ready via `INTERVIEW_MEDIA_MODE`), waiting room, host controls, chat, presence, Yjs relay for collaborative code. |
| Code execution | **Separate service** (`npm run code-runner`) consuming a Redis queue. Drivers: `docker` (production: no network, read-only FS, memory/CPU/pids limits, non-root) and `process` (dev only: temp dir, scrubbed env, timeouts, output caps). SQL challenges run in WASM SQLite. The API server never executes candidate code. |
| AI / intelligence | Deterministic, explainable resume parsing + matching. Scores are **advisory** — never auto-reject. Every report lists matched / missing requirements. |
| Hire → HRMS | `HireService` calls the existing `EmployeeService.create` (provisions login + auto-starts onboarding), de-duplicates by workspace email, copies resume/documents into `peo_documents`, and records `ats_hires`. |

## 2. Recruitment journey

```
Job created → published (now / scheduled) → discovered on careers marketplace → candidate applies
→ resume parsed + match report → screening / shortlist (kanban, bulk) → assessment invite (optional)
→ interview scheduling (smart slots or self-schedule link) → live video + collaborative coding room
→ structured feedback scorecards → consolidated report → final decision → offer (approval → send)
→ candidate accepts → Hire → HRMS employee + onboarding workflow
```

Every stage transition writes `ats_application_events` (audit trail) and can trigger templated communication.

## 3. Permissions (nav slugs)

| Slug | Page | Purpose |
| --- | --- | --- |
| `people.recruit.dashboard` | `/people/recruiting` | Recruiting dashboard |
| `people.jobs` *(existing)* | `/people/recruiting/jobs` | Job requisitions & publishing |
| `people.recruit.pipeline` | `/people/recruiting/pipeline` | Kanban pipeline |
| `people.candidates` *(existing)* | `/people/recruiting/candidates` | Candidate database |
| `people.interviews` *(existing)* | `/people/recruiting/interviews` | Scheduling, calendar, rooms, feedback |
| `people.recruit.assessments` | `/people/recruiting/assessments` | Question bank, coding questions, templates, grading |
| `people.offers` *(existing)* | `/people/recruiting/offers` | Offers, approvals, hire |
| `people.recruit.analytics` | `/people/recruiting/analytics` | Analytics & exports |
| `people.recruit.settings` | `/people/recruiting/settings` | Stages, rejection reasons, templates, careers site |
| `people.recruit.requisitions` | `/people/recruiting/requisitions` | Requisitions, approvals, headcount plan |
| `people.recruit.referrals` | `/people/recruiting/referrals` | Referral program and bonus ledger |
| `people.recruit.talent` | `/people/recruiting/talent` | Talent pools and nurture sequences |
| `people.recruit.diversity` | `/people/recruiting/diversity` | Aggregate diversity reports (HR/admin only; denied to managers, recruiters and hiring managers) |
| `people.my-referrals` | `/people/recruiting/my-referrals` | Every employee: refer people, referral links, status |

Levels: READ 100 (view assigned), WRITE 300 (contribute: notes, feedback), UPDATE 500 (manage), DELETE 800.

System roles added: **Recruiter**, **Hiring Manager**, **Interviewer**, **Technical Evaluator**
(Super Admin / Org Admin / HR Admin = existing Owner, Admin, People roles). Row-level rules:
- Interviewers only see interviews they are assigned to and the candidates of those interviews.
- Feedback is visible to the hiring team of the job (recruiters, hiring manager, HR); an interviewer
  sees others' feedback only after submitting their own (independent feedback).
- Candidates only ever see their own profile, applications, assessments, interviews and offers.

## 4. Data model (`ats_*`)

- **Company & marketplace**: `ats_company_profiles`, `ats_saved_jobs`, `ats_job_alerts`
- **Jobs**: `ats_jobs`, `ats_job_team`, `ats_pipeline_stages` (workspace template + per-job copy)
- **Candidates**: `ats_candidate_accounts`, `ats_candidate_sessions`, `ats_candidate_profiles`,
  `ats_candidates` (workspace record), `ats_resumes` (versions + parsed data)
- **Applications**: `ats_applications` (snapshot, answers, match report), `ats_application_events` (audit),
  `ats_notes`, `ats_rejection_reasons`
- **Scheduling**: `ats_availability`, `ats_busy_blocks`, `ats_interviews`, `ats_interview_participants`,
  `ats_scheduling_links`
- **Interview room**: `ats_room_messages`, `ats_interview_notes` (private), `ats_recordings`,
  `ats_recording_access_log`
- **Coding**: `ats_code_sessions` (Yjs state), `ats_code_snapshots` (version history), `ats_code_executions` (audit)
- **Assessments**: `ats_questions`, `ats_assessments`, `ats_assessment_invites` (attempts + answers + grading + activity totals)
- **Proctoring**: `ats_proctor_snapshots` (camera, screen and ID stills), `ats_attempt_sessions` (one row per
  browser session), `ats_proctor_actions` (staff warn / extend / end / identity), `ats_code_fingerprints`
  (winnowing hashes per submitted answer)
- **Evaluation**: `ats_feedback`
- **Offers & hire**: `ats_offers`, `ats_offer_approvals`, `ats_hires`
- **Comms**: `ats_email_templates`, `ats_communications`, `ats_candidate_notifications`
- **Audit**: `ats_audit_log` (recordings, code execution, offers, hires, data exports)
- **Hiring programs**: `ats_requisitions`, `ats_requisition_approvals`, `ats_referral_links`, `ats_referrals`,
  `ats_talent_pools`, `ats_talent_pool_members`, `ats_nurture_sequences`, `ats_nurture_enrollments`,
  `ats_sla_policies`, `ats_sla_breaches`, `ats_surveys`, `ats_survey_invites`, `ats_diversity_responses`,
  `ats_background_checks`, `ats_reference_checks`, `ats_blind_reveals`
- **Tracking**: `ats_applications.attribution`, `ats_source_costs`, `ats_careers_daily` (anonymous counters),
  `ats_communications.{opened_at,open_count,clicked_at,click_count}`, `ats_communication_clicks`
- **Contact safety**: `ats_candidates.contact_blocked` (`demo` | `bounced` | `requested`), `marketing_opt_out_at`

## 5. API surface

Internal (workforce JWT): `/api/v1/workspaces/:wid/people/recruit/...`
`dashboard`, `jobs`, `jobs/:id/{publish,unpublish,archive,duplicate,team,stages,pipeline}`, `applications`,
`applications/bulk`, `applications/:id/{move,reject,notes,events,match,interviews,assessments,offers}`,
`candidates`, `candidates/:id`, `candidates/compare`, `candidates/duplicates`, `resumes/:id/file`,
`interviews`, `interviews/slots`, `interviews/:id/{reschedule,cancel,feedback,report,room-token}`,
`availability`, `scheduling-links`, `questions`, `assessments`, `assessment-invites`, `code/run`,
`offers`, `offers/:id/{submit,approve,send,revise,withdraw,hire}`, `templates`, `communications`,
`settings/*`, `analytics`, `analytics/performance`, `analytics/export`, `webhooks/*`,
`privacy/{data-map,policy,requests,requests/:id/complete,requests/:id/decline}`,
`candidates/:id/privacy/{export,erase}`, `interviews/:id/room/files` (GET, POST), `interviews/:id/room/files/:fileId` (GET, DELETE),
`assessment-analytics`, `assessments/:id/analytics`, `assessments/:id/analytics/export`, `assessment-invites/:id/report`,
`calendar`, `calendar/connect`,
`calendar/connections/:id` (PATCH, DELETE), `calendar/connections/:id/sync`,
`assessment-invites/:id/proctoring`, `assessment-invites/:id/proctoring/snapshots/:snapshotId` (audited view),
`proctoring/live` (attempts in progress, `?assessmentId=`), `assessment-invites/:id/proctoring/actions`
(POST `warn` | `extend` | `terminate` | `identity`; needs write access).

Hiring programs (same prefix): `programs/settings` (GET, PATCH),
`requisitions` (GET, POST), `requisitions/plan`, `requisitions/:id` (GET, PATCH), `requisitions/:id/{submit,decision,status,jobs}`,
`me/referrals` (GET, POST), `me/referrals/jobs`, `me/referrals/links`, `referrals`, `referrals/stats`, `referrals/:id/bonus`,
`talent/pools` (GET, POST), `talent/pools/:id` (PATCH, DELETE), `talent/pools/:id/members` (GET, POST),
`talent/pools/:id/members/:candidateId` (DELETE), `talent/preview`, `candidates/:id/pools`,
`talent/sequences` (GET, POST), `talent/sequences/:id` (PATCH), `talent/sequences/:id/{enroll,enrollments}`,
`sla/policies` (GET, POST), `sla/policies/recommended`, `sla/policies/:id` (PUT, DELETE), `sla/breaches`, `sla/report`,
`surveys` (GET, POST), `surveys/:id` (PUT), `surveys/report`, `diversity/report`,
`applications/:id/checks`, `applications/:id/checks/{background,references}`, `checks/background/:id` (PATCH),
`checks/background/:id/adjudicate`, `checks/references/:id/cancel`, `applications/:id/reveal`,
`analytics/{sources,careers-funnel,email-engagement,recruiter-activity}`, `analytics/source-costs` (GET, POST), `analytics/source-costs/:id` (DELETE).

OAuth return (no auth; the single-use `state` is the credential):
`GET /api/v1/integrations/calendar/:provider/callback` → `303` to the app.

SMS provider webhooks (no auth; every request must carry a valid provider signature):
`POST /api/v1/integrations/messaging/twilio/status` (delivery receipts) → `204`,
`POST /api/v1/integrations/messaging/twilio/inbound` (STOP / START replies) → empty TwiML.

Public + candidate (candidate JWT): `/api/v1/careers/...`
`jobs`, `jobs/:slug`, `companies/:slug`, `facets`, `auth/{register,login,google,linkedin,refresh,logout,me}`,
`me/{profile,resumes,applications,saved-jobs,alerts,interviews,assessments,offers,notifications,dashboard}`,
`me/privacy/{export,requests}`, `me/phone` (GET, POST to send a code, PATCH opt-in, DELETE), `me/phone/verify`,
`schedule/:token`, `assessment/:token`, `interview/:id/join`,
`me/applications/:id/self-id` (GET, PUT, DELETE — voluntary self-identification).
Token links (no auth): `t/o/:token` (open pixel), `t/c/:id?u=&s=` (signed click redirect), `track` (careers beacon, 120 per 10 min per IP),
`unsubscribe/:token` (POST), `surveys/:token`, `checks/background/:token`, `reference/:token` (GET + POST, 60 per 10 min per IP).
Attempts (`assessments/:token/...` or `me/assessments/:id/...`): `start`, `answers/:questionId`, `answers/:questionId/file`,
`run`, `integrity`, `submit`, `proctoring/consent`, `proctoring/snapshots` (multipart JPEG/WebP ≤ 512 KB,
`kind` = `camera` | `screen` | `id_document`), `proctoring/heartbeat` (every 15 s, 720/hour).
Attempt calls carry `x-attempt-session` (16–64 URL-safe characters); a replaced session gets
`409 ATTEMPT_SESSION_REPLACED` on save, upload, run and submit.

Candidate in the interview room (the room link token, `x-room-token` header or `?t=`):
`interview-room/:id`, `interview-room/:id/files` (GET, POST), `interview-room/:id/files/:fileId` (GET, DELETE).

Realtime: socket.io namespace `/interview` — `room:join`, `room:admit`, `rtc:signal`, `room:chat`,
`room:media-state`, `room:host-action`, `room:recording-consent`, `code:sync`, `code:awareness`, `code:run`,
`chat:share` / `chat:unshare` (publish or withdraw an uploaded file; the room receives `chat:message` / `chat:file-removed`).

## 6. Build checklist

- [x] Architecture study of existing HRMS (auth, RBAC, SQL layer, notifier, files, employees, onboarding)
- [x] Design document (this file)
- [x] Packages: yjs, y-protocols, unpdf, mammoth, sql.js, exceljs · monaco, y-monaco, dnd-kit
- [x] Migration `1740000013800-recruiting-platform` + default stages/reasons/templates seeding per workspace
- [x] Nav modules + system roles
- [x] Recruit access layer, jobs, stages, applications, pipeline moves, bulk actions, notes, audit trail
- [x] Resume parsing (PDF/DOCX), skill/experience/education extraction, explainable matching, duplicates
- [x] Careers marketplace API (search, facets, featured, trending, recommended, related, companies)
- [x] Candidate auth (email/password, Google ID token, LinkedIn OAuth), profile, resumes, applications
- [x] Scheduling engine: weekly availability, busy blocks, buffers, timezones, conflict detection,
      mutual slot finder, self-schedule links, ICS invites, Google/Outlook links, reminders
- [x] Interviews: types, rounds, panels, reschedule/cancel, candidate accept/decline
- [x] Live room: WebRTC mesh, waiting room, admit, host controls, chat, file share, private notes,
      timer, connection quality, reconnect, consent-gated recording with retention + audit
- [x] Collaborative coding: Monaco, multi-file, Yjs CRDT, cursor/selection presence, run + tests,
      snapshots/version history, persistence + reconnection recovery
- [x] Code runner service: Redis queue, docker + process drivers, limits, audit
- [x] Assessment engine: MCQ / multi-select / coding / SQL / text / file; templates, randomization,
      timers, auto + manual grading, reports
- [x] Feedback scorecards (per job / round criteria), independent submissions, consolidated report
- [x] Offers: approval chain, letter generation, send, accept/decline, expiry, revision
- [x] Hire → HRMS employee + onboarding, documents/resume transfer, no duplicates
- [x] Communication templates, variables, bulk email, history, candidate in-app notifications
- [x] Analytics: funnel, sources, time-to-hire/fill, offer acceptance, recruiter/interviewer workload, CSV/XLSX export
- [x] Frontend: careers site + candidate portal
- [x] Frontend: recruiter workspace (dashboard, jobs, pipeline kanban, candidates, compare)
- [x] Frontend: calendar (day/week/month), smart scheduler, availability
- [x] Frontend: interview room + coding workspace
- [x] Frontend: assessments, feedback, offers, analytics, settings
- [x] Verification: migration, typecheck, API smoke tests
- [x] Reliability hardening: transactional mail outbox, cluster-safe job leases, offer state machine,
      optimistic + pessimistic concurrency on pipeline moves, system health, graceful shutdown
- [x] Integrations: signed outbound webhooks (event catalog, transactional event outbox, retries,
      SSRF guard, delivery log, redelivery, secret rotation, auto-disable) + Settings → Integrations
- [x] Interview room hardening: per-instance room ownership lease, per-socket rate limits,
      code pad persistence and client reconnect on shutdown
- [x] Candidate privacy (GDPR Art. 15–20 / DPDP s.11–12): data map, erasure engine, per-employer
      requests with deadlines, retention policy, exports, reference-checked file purge,
      `candidate.erased` webhook + Settings → Privacy & retention and portal "Your data"
- [x] `Idempotency-Key` support on side-effecting endpoints (apply, offer respond/send, hire,
      assessment submit, bulk actions, emails) with per-intent keys in the frontend
- [x] Cluster-wide rate limiting (GCRA in Redis, per-instance fallback, IETF RateLimit headers)
      on the public careers surface, plus `TRUST_PROXY` for correct client IPs
- [x] End-to-end hiring journey check (`npm run check:journey`) through the real routers and
      services in a rolled-back sandbox, including row-level access and candidate isolation
- [x] Observability: Prometheus metrics (`/metrics`), liveness/readiness probes with graceful
      drain, W3C trace context in logs and responses, alert rules in `ops/prometheus/`
- [x] Google Calendar / Microsoft Outlook sync for interviewers: free/busy feeds slot search and
      conflict checks, interviews are written as events (`npm run check:calendar`)
- [x] Candidate text messages (Twilio): verified number with recorded consent, SMS outbox with
      signed receipts and STOP/START, per-workspace switch; the comms settings (sender name,
      reply-to, signature, auto-acknowledge, quiet hours) now drive delivery (`npm run check:messaging`)
- [x] Team and process analytics: interviewer workload and scorecard turnaround, hiring-manager
      pipeline and approval speed, time to fill per job, drop-off by stage; every number ships with
      its definition, and four new exports (`npm run check:analytics`)
- [x] File sharing in the interview room: staged upload, share to everyone or the panel only,
      download, removal, purge, privacy export and erasure (`npm run check:room-files`)
- [x] Assessment analytics: completion and abandonment, score distribution, question quality
      (difficulty, discrimination, distractors, flags), reliability, score by hiring outcome,
      integrity rates, and a per-candidate benchmark (`npm run check:assessment-analytics`)
- [x] Demo data at scale: `npm run seed:recruit` builds a realistic question bank (MCQ, coding
      with runnable tests, SQL on real schemas, written) and simulates 100,000 candidates through
      jobs, pipelines, assessments, interviews, feedback and offers in about a minute; the run is
      tagged, reversible (`--reset`) and silenced so the app never contacts seeded people
      (`npm run check:scale` times every staff screen against a budget)
- [x] Camera proctoring: per-assessment webcam (off / optional / required), consent before start,
      on-device face checks (no face, several faces, looking away), periodic and flagged stills,
      full-screen, copy blocking, extra-display and code-burst signals, an explainable risk score,
      reviewer timeline and audited gallery, retention purge and privacy coverage (`npm run check:proctoring`)
- [x] Editor error checks: compiler, runtime and SQLite errors become inline markers with a
      Problems list; SQL questions get a schema explorer, table/column autocomplete and live
      unknown-table warnings (`npm run check:proctoring-libs` in the frontend)
- [x] Session integrity: per-tab session keys with heartbeats, "latest tab wins" with the old tab
      locked out, server-side concurrent-session, network-change and device-change signals,
      developer-tools and virtual-machine hints (`npm run check:proctoring-live`)
- [x] Live proctoring board: attempts in progress with liveness, progress, time left, sessions and
      risk, refreshed every 5 s; warn, add time, end, and an identity verdict, delivered to the
      candidate through the heartbeat and audited
- [x] Behaviour analytics: time per question against the cohort median, typed vs pasted vs final
      characters, typing rhythm; flags for very fast correct answers, untyped and mostly pasted
      answers, and machine-even typing (counts only, never keystrokes)
- [x] Code similarity: winnowing fingerprints at submit, compared with other candidates' answers
      and the reference solution, robust to renaming, comments and formatting, starter code ignored
- [x] Device and identity checks: on-device phone/book/laptop detection, voice activity (no audio
      leaves the device), whole-screen sharing with periodic stills, photo ID at the start, an
      approximate same-person check, and the reviewer's identity verdict
- [x] Requisitions and headcount plan: approval chain (default approvers, no self-approval),
      hold / resume / cancel, jobs linked to a requisition, optional "approved requisition
      required to publish", auto-fill when the headcount is hired
- [x] Employee referrals: refer form and personal referral links for every employee, duplicate
      and ownership-window rules, coarse progress for the referrer, bonus ledger (pending →
      eligible → approved → paid / forfeited) driven by hires
- [x] Talent CRM: manual and smart pools (skills, tags, sources, locations, experience, silver
      medalists), nurture sequences that stop when the person applies, one-click unsubscribe
- [x] Recruiter SLAs: five metrics, one breach per episode, owner digests, escalation to
      recruiting admins and hiring managers, breach report
- [x] Candidate experience surveys: NPS plus ratings at five pipeline moments, fatigue and
      expiry rules, reports with small-group suppression
- [x] Voluntary diversity self-ID with k-anonymous funnel reports and the four-fifths check;
      never visible to the hiring team, deleted on erasure
- [x] Background checks (consent page, manual provider port, adjudication with a pre-adverse
      waiting period) and reference checks (single-use referee forms)
- [x] Blind review: server-side redaction of name, contact, photo and optionally education until
      a stage, per-job override, audited reveal with a reason
- [x] Tracking: first-touch UTM attribution and spend per source (cost per applicant and hire),
      anonymous careers funnel, signed email open/click tracking, recruiter activity (recruiting
      managers only)
      (`npm run check:programs`)
- [x] Frontend for hiring programs: Requisitions (list, drawer with approval chain, headcount
      plan, job linking), Referrals (ledger, bonus actions, top referrers), My referrals (refer form,
      personal links, progress), Talent pools (smart criteria preview, members, nurture sequence
      editor), Analytics → Service levels / Candidate surveys / Sources & tracking, Diversity report,
      an application Checks tab (consent request, results, pre-adverse flow, referees), blind-review
      banner with audited reveal, requisition + blind-review fields on jobs, Settings → Hiring programs,
      and candidate pages for surveys, background consent, references, unsubscribe and self-ID

## 7. Environment

| Variable | Purpose |
| --- | --- |
| `CANDIDATE_JWT_SECRET` | Candidate token signing (falls back to a derivation of `JWT_ACCESS_SECRET`) |
| `GOOGLE_CLIENT_ID` | Google sign-in for candidates (ID token verification) |
| `LINKEDIN_CLIENT_ID` / `LINKEDIN_CLIENT_SECRET` / `LINKEDIN_REDIRECT_URI` | LinkedIn OpenID Connect |
| `CODE_RUNNER_DRIVER` | `docker` (default in production) or `process` (dev) |
| `CODE_RUNNER_CONCURRENCY` | Parallel executions per runner instance |
| `CODE_RUNNER_ALLOW_PROCESS` | Must be `true` to allow the process driver when `NODE_ENV=production` |
| `INTERVIEW_ICE_SERVERS` | JSON array of STUN/TURN servers for WebRTC |
| `INTERVIEW_MEDIA_MODE` | `mesh` (default) or `sfu` (plug an SFU such as LiveKit for large panels) |
| `RECORDING_RETENTION_DAYS` | Default recording retention (90) |
| `RECRUIT_SECRETS_KEY` | Key for webhook signing secrets, SMS codes and signed public links (unsubscribe, email tracking); falls back to a derivation of `JWT_ACCESS_SECRET` |
| `RECRUIT_WEBHOOKS_ALLOW_PRIVATE` | `true` allows webhook delivery to private networks in production (default: blocked) |
| `INTERVIEW_ROOM_OWNERSHIP` | `local` disables the Redis room-ownership lease (single instance without Redis) |
| `RATE_LIMIT_BACKEND` | `memory` keeps rate limits per process (single instance without Redis); default is Redis |
| `METRICS_TOKEN` | Bearer token for `GET /metrics`; without it the endpoint is open in development and disabled in production |
| `SHUTDOWN_DRAIN_MS` | Time between failing readiness and closing the listener on SIGTERM (default 5000 in production, 0 otherwise, max 6000) |
| `TRUST_PROXY` | Express `trust proxy` (hop count, `true`, or subnets) so `req.ip` is the client behind a load balancer |
| `API_PUBLIC_URL` | Public origin of this API; OAuth redirect URIs are built from it (default `http://localhost:$PORT`) |
| `CALENDAR_GOOGLE_CLIENT_ID` / `CALENDAR_GOOGLE_CLIENT_SECRET` | Google Calendar OAuth client (falls back to `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`). Redirect URI: `$API_PUBLIC_URL/api/v1/integrations/calendar/google/callback` |
| `CALENDAR_MICROSOFT_CLIENT_ID` / `CALENDAR_MICROSOFT_CLIENT_SECRET` / `CALENDAR_MICROSOFT_TENANT` | Microsoft Entra app for Outlook (tenant defaults to `common`). Redirect URI: `$API_PUBLIC_URL/api/v1/integrations/calendar/microsoft/callback` |
| `SMS_PROVIDER` | `twilio` enables candidate texts; `console` logs them instead (refused in production). Unset: no texting, and the workspace switch is hidden |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` | Twilio credentials. The auth token also verifies webhook signatures |
| `TWILIO_MESSAGING_SERVICE_SID` / `TWILIO_FROM` | Sender: a Messaging Service (preferred: sender pools, opt-out handling) or a single number. Set the service's inbound webhook to `$API_PUBLIC_URL/api/v1/integrations/messaging/twilio/inbound`; delivery receipts are requested per message at `…/twilio/status` when `API_PUBLIC_URL` is set |

## 8. Architecture

### 8.1 High-level view

```
 Browser (Next.js)                          zinx-node-backend (N stateless API instances)
 ├─ careers site / candidate portal ──┐     ├─ HTTP routers (/api/v1/careers, /workspaces/:id/recruit)
 ├─ recruiter workspace              ├──▶  │    └─ services (application layer, one UnitOfWork per use case)
 └─ interview room (WebRTC + Yjs) ───┘     │         └─ domain modules (pure: matching, scheduling, offer lifecycle)
                                           ├─ Socket.IO /interview-room namespace (signalling + Yjs relay)
                                           ├─ BackgroundJobRunner ──▶ platform_job_leases (singleton per cluster)
                                           └─ MailOutbox ──▶ SMTP
 PostgreSQL (ats_*, platform_job_leases, ats_mail_outbox)   Redis (code-run queue)   code-runner worker(s)
```

Layering inside `src/recruit`:

| Layer | Examples | Rule |
| --- | --- | --- |
| Routes | `routes/*.routes.ts` | Parse with Zod, call one service method, no SQL |
| Services | `applications.service.ts`, `offers.service.ts` | Own the transaction, enforce RBAC through `RecruitAccess` |
| Domain | `domain/offer-lifecycle.ts`, `scheduling/slots.ts`, `matching.ts` | Pure functions, no I/O, unit tested |
| Infrastructure | `infra/mail-outbox.ts`, `platform/jobs/*` | Adapters behind small interfaces (`JobLeaseStore`, `Mailer`) |
| Composition | `recruit/composition.ts` | The only place that wires concrete classes together |

### 8.2 Decision records

**ADR-1 · Transactional mail outbox.** Emails used to be sent with `setTimeout` after commit, which lost
mail on restart (including delayed rejections) and could send mail for rolled-back transactions.
Every email is now an `ats_mail_outbox` row written in the same transaction as the business change.
The `recruit.mail-outbox` job claims due rows with `FOR UPDATE SKIP LOCKED` and a claim lease
(`locked_until`), so many instances drain in parallel and a crashed worker's rows are reclaimed.
Failures retry with exponential backoff and jitter (30 s doubling, capped at 6 h, default 6 attempts),
then mark the row and its `ats_communications` entry as failed. Scheduled sends (`sendAt`) replace
in-memory delays, and `cancelPending` cancels a pending rejection when a candidate is moved back.
Bodies of `auth` mail (verification and reset links) are redacted once sent, and sent rows are purged
after 30 days. Delivery is at-least-once: a crash between SMTP acceptance and the status update can
send a duplicate, which is preferable to a lost email.

**ADR-2 · Cluster singleton jobs through leases.** Each periodic job acquires a row in
`platform_job_leases` with an atomic upsert (`ON CONFLICT … WHERE locked_until < now()`). The lease
doubles as "not before": acquire sets it to the timeout, and completion sets it to
`started + interval`, so a job runs once per interval across the whole cluster no matter how many
instances poll. The runner polls with jitter, prevents overlap inside the process, aborts runs with an
`AbortSignal` at the timeout, records telemetry (status, duration, error, run/failure counts) and
drains in-flight jobs on shutdown. The mail drain is the only non-singleton job because `SKIP LOCKED`
already makes it safe to run in parallel.

**ADR-3 · Offer lifecycle as a state machine.** `domain/offer-lifecycle.ts` is the only definition of
which action is legal in which status (edit, submit, approve, reject, send, revise, withdraw, respond,
expire, hire). Services call `assertOffer`, which keeps the existing error codes, and the API returns
`actions` and `permissions` so the UI never re-derives business rules.

**ADR-4 · Concurrency on the pipeline.** Moves and rejections lock the application row
(`SELECT … FOR UPDATE`). Clients send `expectedStageId`, and a mismatch returns
`409 STALE_STAGE` with the current stage. The frontend refetches on 409, so two recruiters dragging
the same card cannot silently overwrite each other. Bulk actions lock rows in sorted id order to
avoid deadlocks.

**ADR-5 · Operability.** `GET /workspaces/:id/recruit/system/health` aggregates job telemetry, outbox
depth and failures, and code-runner reachability into `ok`/`degraded` with explicit issues. A job is
overdue after 3 missed intervals plus 60 s. Settings → System renders this view and lets admins run
a singleton job now. `scripts/recruit-ops-status.ts` prints the same data from the CLI without
secrets. The HTTP server exposes `onShutdown` hooks so the recruiting module stops its jobs and the
code runner before the database pool closes.

**ADR-6 · Outbound webhooks.** `recordEvent` is the single write path for the application
timeline. Event types in the public catalog (`domain/webhook-events.ts`, e.g.
`application.stage_changed`, `offer.accepted`, `application.hired`) are also written to
`ats_event_outbox` in the same transaction with the same id. The catalog decouples the stable
integration contract from internal event names. Payloads are thin: ids plus allow-listed scalar
fields, so notes, reasons and personal data never leave through a webhook. The `recruit.webhooks` job
(every 5 s, safe on all instances) fans each event out to matching endpoints. A unique
`(webhook_id, event_id)` key makes the fan-out idempotent. Each delivery is signed with
[Standard Webhooks](https://www.standardwebhooks.com) (`webhook-id` = event id, stable across
retries), so off-the-shelf verifiers work. Non-2xx responses retry with backoff for 8 attempts
(about 4 h). A 410 response or 30 consecutive failures disable the endpoint, evaluated atomically in
SQL. Signing secrets are encrypted at rest (AES-256-GCM) and shown once. Delivery is guarded
against SSRF: https only, no credentials in URLs, and loopback, private, link-local and metadata
ranges are refused inside the socket's DNS lookup, which defeats DNS rebinding. Redirects are not
followed.

**ADR-7 · Interview room ownership and hardening.** Room state stays in memory, which is right for
low-latency signalling, but each room now has exactly one owner instance. The owner holds a Redis
lease (`SET … PX 30s`, refreshed every 10 s, compare-and-set Lua scripts). Other instances refuse
the handshake with a retryable `ROOM_ELSEWHERE`, and the client retries with backoff, so a load
balancer with interview-id affinity, or plain retries, converges on the owner instead of silently
splitting a room. The lease fails open if Redis is down. Every socket has per-event token-bucket
limits: CRDT and ICE traffic get large bursts, chat and code runs small ones. Throttled messages are
acked `RATE_LIMITED`, and persistent flooders are disconnected. On shutdown the gateway persists
every code pad, emits `room:server-restart` (clients reconnect after about 1–2 s) and releases its
leases.

**ADR-8 · Candidate privacy: anonymise, don't delete.** `privacy/data-map.ts` lists every table that
holds candidate data, with its scope (workspace or careers account), treatment (delete, anonymise,
redact or retain) and the reason. `privacy/candidate-eraser.ts` has one step per entry, typed
`satisfies Record<CandidateTable, Step | null>`, so a data-map entry without a step does not compile,
and `scripts/recruit-privacy-check.ts` fails if a new `ats_*` table with a candidate link column is
not classified. Steps run in foreign-key order inside one transaction. Identity, contact details,
resumes, notes, messages and free text are removed. Stage, source, dates and scores stay, so funnel
analytics stay correct. Hired candidates are refused (`CANDIDATE_HIRED`), because their data is now
part of the employee record. Files are not deleted inline: keys go to `ats_storage_purge` in the
same transaction, and the drain deletes a file only when no live row still references it. One
portal resume can back applications at several employers, and a rolled-back erasure must delete
nothing. Each employer is the controller of its copy. Deleting a careers account therefore removes
platform data immediately and opens an erasure request in each workspace, due after
`privacy_request_days` (default 30). Candidates can also ask a single employer. Staff complete or
decline requests (a decline needs a stated legal basis, which the candidate sees). Requests still
pending at the deadline are fulfilled by the `recruit.privacy` job (every 15 min), which also
applies the optional `candidate_retention_months` policy and drains the purge queue. Erasure emits
the identifier-only `candidate.erased` webhook so downstream systems can erase their copies
(GDPR Art. 19). System health reports requests due within 7 days, overdue requests and failing
purges.

**ADR-9 · Idempotency keys.** Retries are normal: mobile networks drop responses, users double
click, and clients retry after timeouts. Unsafe endpoints with real-world side effects accept an
`Idempotency-Key` header (IETF httpapi draft, the same model as Stripe), implemented once in
`platform/http/idempotency.ts` behind an `IdempotencyStore` port (Postgres in production, memory
in tests). The key is scoped by identity (staff user, candidate account, or public) plus method and
path. The request body is fingerprinted with order-independent JSON. The first request claims the
key with an atomic upsert and a 60 s lease. Its JSON response is stored before it is sent, so any
response a client has seen can be replayed (`Idempotent-Replayed: true`) for 24 h. A retry while the
first request is running gets `409 IDEMPOTENCY_IN_PROGRESS` with `Retry-After`. The same key with a
different body gets `422 IDEMPOTENCY_KEY_REUSED`. Auth failures, conflicts, throttling and 5xx are
not stored, so a retry really runs again. A crashed request's key is taken over once its lease
lapses, and a claim token fences the stale owner so it cannot overwrite the result. The header is
optional, so existing clients are unchanged. If the store is down, requests run without
de-duplication rather than failing. Applied to: careers apply, offer respond (portal and token
link), assessment submit, offer send, hire, candidate emails and bulk pipeline actions. The
frontend's `useIntentKeys` gives each intent one key: the same variables reuse the key until a
definite outcome, and a later identical action gets a new key.

**ADR-10 · Rate limiting the public surface.** The careers API is open to the internet, and the
original limiter was a fixed window in process memory, applied only to auth. With N instances it
allowed N times the limit, it reset on every deploy, and it let a burst of 2× through at each window
edge. Limits now use GCRA (`platform/ratelimit/gcra.ts`). The state is one timestamp per subject,
and there are no window-edge bursts. The algorithm runs as one atomic Redis Lua script using Redis
`TIME`, so all instances share a quota without clock sync. A TypeScript twin of the script is unit
tested. When Redis is unreachable, the limiter falls back to per-instance GCRA rather than failing
open or blocking traffic, and System health reports the degradation. Policies live in one
reviewable catalog (`recruit/http/rate-policies.ts`):
- a 600/min per-IP ceiling on all `/api/v1/careers` traffic;
- per IP: auth, outgoing mail, search;
- per target email: sign-in, against distributed credential stuffing;
- per candidate account: apply, uploads, data export.

Subjects are hashed before storage, because IPs and emails are personal data. Responses carry
`RateLimit-Policy` / `RateLimit` (IETF draft), and refusals return 429 with `Retry-After`. The
middleware composes several rules per route and refuses if any rule refuses. Rate limits run before
idempotency, so replays also count. `TRUST_PROXY` must be set behind a load balancer. Otherwise every
client shares the proxy's IP. The Redis clients for rate limits and room ownership share one connect
promise across concurrent callers. Without it, a burst at startup failed over to local mode (the
live check caught 22 of 60 requests admitted instead of 10).

**ADR-11 · Observability and lifecycle.** The pieces are in `platform/observability/`.
- **Metrics.** Prometheus metrics live on a private registry, so tests and multiple apps don't share
  global state. HTTP is measured RED-style (rate, errors, duration) with an
  `http_server_request_duration_seconds` histogram labelled by method, route template and status
  class. Ids and tokens in mount paths are collapsed, and unmatched requests share one `unmatched`
  label, so scanners cannot blow up series cardinality.
- **Pull gauges.** Each module keeps its own numbers, and they are read at scrape time: Postgres
  pool saturation, job runs/failures/duration, mail outbox and webhook queue depth, rate-limit
  degradation, readiness. Nothing is computed between scrapes. Queue gauges are cluster-wide and
  reported by every instance, so the alert rules aggregate them with `max()`. A failing collector
  reports `NaN` (a gap), never a fake 0.
- **Counters.** Rate-limit refusals and idempotency outcomes are counted through injected hooks, so
  the platform middleware stays free of metrics dependencies.
- **Securing `/metrics`.** It needs `METRICS_TOKEN` (constant-time compare) and is off in
  production when no token is set.
- **Probes.** `GET /health/live` says whether to restart the process. `GET /health/ready` says
  whether to send it traffic: Postgres is required, Redis is reported but optional, and each probe
  has a 1.5 s timeout. Redis degrades gracefully, so making it required would turn a cache blip
  into a fleet-wide outage.
- **Shutdown.** On SIGTERM, readiness fails first. The server waits `SHUTDOWN_DRAIN_MS` so the
  balancer stops routing, then closes the listener and its idle keep-alive sockets, and runs the
  module shutdown hooks.
- **Tracing.** Every request continues the caller's W3C `traceparent` or starts a new trace, echoes
  it in the response, and adds `traceId` to request and error logs. A downstream tracer such as
  OpenTelemetry can adopt the same ids later.
- **Alerts.** `ops/prometheus/zinx-api-alerts.yml` encodes the operational expectations: 5xx
  ratio, p99 latency per route, instances out of rotation, event-loop lag, pool waiting, Redis
  degradation, mail backlog and failures, webhook failures, failing jobs, abuse spikes. A unit test
  fails if a rule references a metric the API no longer exports.

**ADR-12 · Journey testing in a rolled-back sandbox.** Unit tests cover the components, but
most of the bugs found so far sat between them: route gates versus role grants, and state rules
spread over several services.
- **The sandbox.** `scripts/recruit-journey-check.ts` builds the production recruit module (the
  same `createRecruitModule` wiring, routers, validation, idempotency and rate limits) on a
  `SandboxUnitOfWork`: one connection and one outer transaction. Each unit of work becomes a
  savepoint, and the outer transaction is rolled back at the end.
- **What it drives.** Over real HTTP it runs the whole journey from job to hire, as a super-user
  recruiter, a plain member holding exactly the Interviewer role's catalog grants, and two
  candidates.
- **What is faked.** Only the HRMS employee port, because it provisions login accounts through a
  separate connection.
- **Limits.** Postgres cannot make a savepoint read-only, so `BEGIN READ ONLY` is not enforced.
  Everything in one transaction shares `now()`, so assertions never rely on timestamp order;
  where the code under test compares timestamps, the check stamps changes with `clock_timestamp()`.
  The harness (`scripts/lib/recruit-harness.ts`) is shared by the journey and calendar checks.
- **Bugs it found and fixed:**
  - The Interviewer and Technical Evaluator roles lacked `people.candidates` READ, so panel members
    could not open their candidate or submit feedback. The grant is row-scoped, and the check
    proves list, search, compare and communications stay limited to the user's panels.
  - Staff could move or reject an application the candidate had withdrawn. That re-opened it, or
    emailed a rejection to someone who had already withdrawn.

**ADR-13 · External calendar sync (Google Calendar, Microsoft Outlook).** Interviewers connect
their own calendar from the availability sheet. Two independent flows, each can be switched off:
- **Ports and adapters.** `CalendarProvider` is the port; `GoogleCalendarProvider` (Calendar v3)
  and `MicrosoftCalendarProvider` (Graph) are stateless adapters that get tokens passed in. A
  provider is offered only when its OAuth client is configured.
- **Connect.** OAuth authorization code with PKCE (S256). The `state` is random, stored hashed,
  bound to user, workspace and provider, single-use (deleted on read) and valid for 10 minutes.
  The callback always answers with a `303` to the app (`?calendar=connected|denied|expired|…`),
  so the browser never sees an API error page. `returnTo` must be a same-origin relative path.
- **Tokens.** Access and refresh tokens are sealed with `SecretBox` and never returned by the API.
  Tokens are refreshed 2 minutes before expiry, and the rotated refresh token (Microsoft always
  rotates) is persisted.
- **Read side: busy time.** Free/busy for the next 60 days is imported into `ats_busy_blocks`
  (`source` = provider, `connection_id` set), replacing the previous import. Slot search and
  conflict checks read only this local read model, so no provider call sits on a request path.
  Our own interview events are excluded, otherwise an interview would block its own reschedule.
  Imported blocks cannot be deleted locally (`409 BUSY_BLOCK_SYNCED`).
- **Write side: interviews as events.** A level-triggered reconciler compares the interviews a
  user is on (scheduled to completed, up to 180 days ahead, candidate not erased) with
  `ats_calendar_events`, and writes only when an event's fingerprint changed. Creation is
  idempotent: Google uses a client-chosen event id (a retried create gets 409 and becomes an
  update), Graph uses `transactionId`. Events deleted by the user are recreated. Cancelled,
  removed-from-panel and erased-candidate interviews are deleted remotely; interviews that simply
  aged out stay as history. Attendees are never emailed by the provider (`sendUpdates=none`):
  candidate communication stays with our own templates.
- **Scheduling.** The `calendar-sync` job (every 30 s, any instance) marks a connection due when
  one of its interviews changed since the last event sync. It then claims due connections with
  `FOR UPDATE SKIP LOCKED`, and every connection also syncs every 5 minutes. The change
  watermark uses the database clock and is kept as text: an app-server clock, or a JS `Date`
  (which drops microseconds), would make changes look older or newer than they are.
- **Failures.** `CalendarAuthError` (revoked grant, `invalid_grant`) sets `reauth_required` and
  stops syncing until the user reconnects, which reuses the same connection. `CalendarTransientError`
  (429, 5xx, network) backs off exponentially up to 1 hour and honours `Retry-After`. Provider
  calls never run inside a database transaction.
- **Privacy.** Events carry the candidate's name and job title, and are removed when the candidate
  is erased. `ats_calendar_events` holds only ids and is classified non-personal.
- **Verification.** `scripts/recruit-calendar-check.ts` drives all of this over HTTP against an
  in-memory provider that verifies PKCE and rotates tokens, in the rolled-back sandbox. It found
  the clock and precision bugs in the watermark.

**ADR-14 · Candidate messaging channels and the comms policy.** Email stays the record of every
message; a text is a short, optional extra for time-critical updates.
- **Channel port.** `TextChannel` (send, verify webhook, parse receipt and inbound) with a
  `TwilioSmsChannel` adapter (REST over `fetch`, HMAC-SHA1 signature check verified against
  Twilio's published test vector) and a console adapter for development. WhatsApp or another
  provider is a new adapter; the outbox, consent and templates do not change.
- **Consent first.** A number is texted only after the candidate proves they hold it (a 6-digit
  code, HMAC'd with a server secret, single-use, 10 minutes, 5 attempts, resend after 60 s,
  5 codes a day, plus a per-IP limit against SMS pumping) and ticks a versioned consent text.
  Version and time are stored; changing the number resets both and cancels queued texts.
  Consent is checked again when a text is sent, so a text held by quiet hours never goes out
  after the candidate replied STOP.
- **Separate outbox.** `ats_text_outbox` mirrors the mail outbox (enqueued in the business
  transaction, `SKIP LOCKED` claims with a lease, backoff from 30 s capped at 1 hour, 5 attempts).
  Texts have their own table because they have their own life cycle: `sent → delivered |
  undelivered` receipts (out of order safe, `delivered` is final), opt-out keywords, and wiped
  bodies for verification codes. Twilio error 21610 (recipient unsubscribed at the carrier)
  fails the text without retry and opts the number out locally. Staff "retry" on a failed text
  re-queues that text only, never an email.
- **What is texted.** Only interview invites, changes, cancellations and reminders,
  self-scheduling links, assessment invites and offers, each from a short template with a link
  and the `Reply STOP` footer, fitted to at most 3 segments (GSM-7 or UCS-2 aware). Never
  rejections or bulk mail. The workspace switch (`sms_enabled`, refused with
  `409 SMS_UNAVAILABLE` when no provider is configured) and the candidate's own opt-in both
  have to be on.
- **Comms policy.** `loadCommsPolicy` turns the workspace settings, which were stored but unused
  until now, into delivery rules. Sender name and reply-to are set on outgoing mail, with CR/LF
  rejected so headers cannot be injected. The signature is appended (not to account mail), and
  auto-acknowledge controls the application-received email. Quiet hours (workspace timezone,
  may wrap midnight) hold non-urgent email; interview, assessment and offer messages always go
  at once. Texts other than reminders and cancellations also wait out the night (21:00 to 08:00
  by default).
- **Privacy.** Both tables are in the data map: numbers are deleted with the account and
  included in the candidate export; erasure cancels queued texts and blanks number and body.
  Delivered rows are purged after 30 days.
- **Verification.** `scripts/recruit-messaging-check.ts` runs the real Twilio adapter over a fake
  HTTP transport in the rolled-back sandbox: verification and its limits, the workspace switch,
  delivery and receipts (forged → 403), quiet hours, STOP and START, transient and permanent
  failures, staff retry, mail policy, export and deletion. Writing it found that retrying a
  failed text would have emailed the candidate as well.

**ADR-15 · Team and process analytics.** The overview answers "how is the pipeline doing";
`GET analytics/performance` answers "where is the process slow and who is overloaded".
- **One definition per number.** `analytics/metric-definitions.ts` is the catalogue: label, unit
  and an exact definition for each metric. The API returns it with the data and the UI shows it
  as a tooltip, so a dashboard, a CSV and a conversation all mean the same thing by "time to fill".
- **Rules separate from SQL.** `analytics/metrics.ts` is pure (time to fill, alignment, drop-off
  attribution, medians) and unit tested. `analytics/performance.queries.ts` only aggregates rows,
  each query taking the same access-scoped filter as the overview.
- **Time to fill.** A job is filled when its last vacancy is: the N-th hire or accepted offer,
  measured from publication. Open jobs report days open instead. Fills are per job, so the
  recruiter filter does not apply to it (the definition says so).
- **Interview completion.** Only interviews already due count. Past interviews still marked
  scheduled are reported as unrecorded, not as held, and the UI asks for them to be closed out.
- **Approval clock.** A step's wait starts when the previous step was decided (or the offer was
  submitted for step 1), so a slow first approver is not charged to the second.
- **Drop-off attribution.** A withdrawal or rejection is charged to the stage the candidate left
  from, taken from the last exit event, falling back to the current stage.
- **Alignment is a calibration aid, not a score.** The share of an interviewer's decided
  candidates where the recommendation matched the outcome, holds excluded, hidden below five
  decisions. It flags interviewers to calibrate with; it is not a performance rating.
- **Verification.** `scripts/recruit-analytics-check.ts` seeds two jobs, interviews, feedback,
  a two-step approval and exits in the rolled-back sandbox and asserts every figure, the 403 for
  roles without analytics access, the four new exports and that the overview is unchanged.

**ADR-16 · File sharing in the interview room.** Both sides can share a file during the
interview, either with everyone or, for interviewers, with the panel only.
- **Upload, then share.** `POST …/room/files` stores the bytes and records a *staged* row on
  any API instance. The uploader then sends `chat:share` over the socket; the instance that owns
  the room checks admission and the channel, writes the chat message and broadcasts it. Bytes
  never go over the socket, and room state keeps a single writer without cross-instance pub/sub.
  Staged files nobody shared are purged after an hour.
- **One upload policy.** Type allowlist, magic-byte check, 10 MB cap and name sanitising are
  the shared `PeopleFileStore` rules used for resumes and documents. Per room: 40 files, at most
  5 unshared uploads per person; candidate uploads are also limited per IP (`careers.room-upload`).
- **Who sees what.** The candidate never learns that panel files exist: listing and download
  return 404, exactly like a missing file. Staff access follows the room (panel, or recruiters
  with access to the application). The candidate authenticates with the room link token.
- **Safe downloads.** Always `attachment` except raster images requested for preview, with
  `nosniff`, `Content-Security-Policy: sandbox` and `no-store`, so an uploaded document cannot
  run script on the API origin.
- **Removal.** The uploader, or the host, can withdraw a file. The chat message stays and is
  marked removed so the conversation still reads correctly; the bytes go to the reference-checked
  storage purge queue in the same transaction, and the removal is audited.
- **Privacy.** `ats_room_files` is in the data map (deleted on erasure, bytes purged). The
  employer-side export now includes room chat and shared-file metadata. Writing the check
  found that erasing a candidate who had chatted in a room failed: the eraser blanks the sender
  name, which was `NOT NULL`. The migration relaxes the column.
- **Verification.** `scripts/recruit-room-files-check.ts` runs the real socket gateway and HTTP
  routers in the rolled-back sandbox, with the candidate using the link from the invite email.

**ADR-17 · Assessment analytics.** Recruiters see whether a test works, not only who passed it.
- **Classical test theory, computed in the service.** Per question: *difficulty* (mean share of
  points), *discrimination* (top 27 % minus bottom 27 % by total score) and *item-rest
  correlation* (question score against the total without that question, so a question cannot
  correlate with itself). The maths is pure (`psychometrics.ts`, `assessment-report.ts`) and
  unit-tested; SQL only reads facts, at most the 5,000 most recent graded attempts.
- **Flags, with conservative rules.** Too easy (p ≥ 0.9), too hard (p ≤ 0.2), barely separates
  (item-rest r below 0.2, or D when r is unavailable), often skipped (under 80 % answered), and
  *check the answer key* whenever stronger candidates do worse (r or D below 0). Low discrimination is not reported on very easy or very hard
  questions, where it is expected, but a negative one always is. No flags below 10 attempts.
- **Distractors.** For choice questions, the share of attempts picking each option; an
  unpopular distractor or a popular wrong answer is visible at a glance.
- **Reliability only where it is valid.** Cronbach's alpha needs every attempt to answer the
  same questions, so it is reported for fixed forms and explained as unavailable for randomised ones.
- **Outcome link, not a verdict.** Mean score of hired versus rejected candidates, hidden until
  each side has five. It shows whether the test tracks hiring decisions; it does not validate it.
- **Benchmark for one candidate.** Percentile (ties count half), section and question scores
  next to the cohort average. The cohort is every other graded attempt in the workspace, and only
  aggregates are returned, so a hiring manager limited to their jobs learns nothing about
  individual candidates elsewhere. Ungraded attempts return `409 ATTEMPT_NOT_GRADED`.
- **Access and exports.** Reading needs `people.recruit.assessments`; counts follow the
  caller's visible jobs. Exports (attempts and question analysis, Excel or CSV) share the
  tabular renderer with the recruiting analytics and are audited as `analytics_exported`.
- **Verification.** `scripts/recruit-assessment-analytics-check.ts` has twelve candidates take a
  real assessment through the candidate API, plus cancelled, open, never-started, abandoned and
  timed-out invites, and asserts every figure, the flags, the role matrix and both exports.

**ADR-18 · Demo data at scale, without side effects.** `scripts/seed-recruit-demo.ts` fills one
workspace with enough data to judge screens and queries at realistic volume.
- **Content first, then a simulation.** A curated bank (choice questions with explanations, coding
  problems with starter code and hidden tests, SQL questions on two real schemas with reference
  queries, written prompts) is written once; the 100k candidates are then *simulated*: each moves
  through a funnel with stage-specific pass rates, assessment scores from an item-response model,
  interview feedback that agrees with the score, offers and approvals. Timelines are causal (no
  event before its cause, nothing in the future), so analytics show real-looking trends.
- **Deterministic and fast.** Seeded PRNG (`--seed`), stable ids, multi-row inserts through a
  buffer flushed every 2,000 candidates, one transaction under an advisory lock, `ANALYZE` at the end.
- **Reversible.** Every run is registered in `platform_seed_runs`; `--reset` deletes exactly the
  seeded rows using a dependency-ordered cascade read from `pg_constraint`, so new tables are covered.
- **Silenced by construction.** Seeded people use reserved domains, but background jobs would still
  try to contact them. The run therefore stamps interview reminders as sent, cancels queued mail and
  texts for seeded applications, withdraws notifications it caused and never leaves an attempt open.
  `--silence` re-applies this to an older run. (Before this rule existed, the running dev server sent
  210 reminder emails to unroutable example.* addresses; they were cancelled and the rule added.)
- **Queries that survived the volume.** The dashboard trend and the source funnel were rewritten
  as grouped CTEs with a `(workspace_id, applied_at)` index (dashboard 1.2 s → 0.26 s, analytics
  4.4 s → 1.35 s at 127k applications). The source query also stopped counting rejected applications
  as shortlisted: progress now means the current stage *or any stage the application passed through*.

**ADR-19 · Camera proctoring.** Proctoring supports a human reviewer; it never scores or rejects.
- **Detection on the device.** Face checks run in the candidate's browser with MediaPipe BlazeFace
  (WASM and model self-hosted under `/proctoring/mediapipe`, model pinned by SHA-256 in
  `scripts/vendor-mediapipe.mjs`; GPU, then CPU, then the browser's FaceDetector, then camera-only).
  About 3 ms per frame at two checks a second. Video is never uploaded; only 320×240 JPEG stills.
- **Debounced signals.** A pure tracker (`lib/careers/presence.ts`) turns frames into episodes:
  no face for 3 s, more than one face for 1.5 s, head turned (nose offset from the eye midpoint
  above 0.38 eye-widths) for 4 s. Each episode is reported once, needs 1.5 s to clear, and each kind
  has a 20 s cooldown, so blinks or a hand over the face never count.
- **Other signals.** Tab switches, focus loss, paste, copy (optionally blocked), full-screen exits
  (optionally enforced with a return-to-full-screen screen), an extra display (`screen.isExtended`),
  the camera stopping, and *code bursts*: 160+ characters inserted without a paste event.
- **Consent is explicit and recorded.** The pre-start screen says exactly what is monitored, shows
  the camera preview and a live face check, and records consent with device label and display count.
  With the camera *required*, `start` returns `409 PROCTORING_CONSENT_REQUIRED` until consent is
  granted, and the attempt shows a blocking screen while the camera is off (answers and timer continue).
- **Server rules.** Stills are type-sniffed, at most 512 KB, only while the attempt is started and the
  camera consented, spaced (interval stills at least half the interval apart, flagged ones 5 s, 800 per
  attempt) and rate-limited per invite. Stored through the people file store; a failed insert removes the file.
- **Explainable risk.** `integrityRisk` adds capped points per signal (e.g. another person 18 each,
  max 45; tab switch 4, max 32) into a 0–100 score: below 25 low, 55+ high. The reviewer sees each
  signal with its count and points, a merged timeline relative to the start, and the stills; opening a
  still is audited (`proctor_snapshot viewed`) and stills load only on request.
- **Retention and privacy.** Stills are deleted after the assessment's `retentionDays` (7–365,
  default 90) by an hourly job; erasure deletes them and purges the files; exports include consent,
  signals and the still count.

**ADR-20 · Editor error checks.** Compiler and runtime output is parsed client-side
(`lib/recruit/diagnostics.ts`) into Monaco markers: gcc/clang, Go, rustc (`-->` lines), javac, tsc,
C#, Python tracebacks (deepest frame in the candidate's file) and Node stacks (frames with columns
first). Frames in harness or runtime files are dropped. SQLite reports a token, not a position, so
`near "X"`, `no such column/table`, `ambiguous column` and `incomplete input` are located in the query
(ignoring comments). SQL questions parse their `CREATE TABLE` statements (`lib/recruit/sql-schema.ts`)
for a schema explorer (keys and references), table/column/alias-aware completion and live
unknown-table warnings that skip CTE names and string literals.

**ADR-21 · Session integrity over heartbeats.** Each tab makes a random session key
(sessionStorage, re-issued if a duplicated tab already holds it, checked over `BroadcastChannel`)
and sends it as `x-attempt-session` on every attempt call. It also sends
`POST …/proctoring/heartbeat` every 15 s with the current question, visibility, activity totals
and, once, an environment summary (screen, GPU renderer, timezone, cores).
- **Latest tab wins.** With `singleSession` (default on), a new key takes over. The old one is told
  `superseded` and gets `409 ATTEMPT_SESSION_REPLACED` on writes, but only while the new holder was
  seen in the last 60 s, so a crashed tab never locks anyone out. "Continue here" makes a fresh key.
- **Server-only signals.** `concurrent_session`, `network_change` (a different /24 or /48 prefix) and
  `device_change` (a different browser or OS family) are raised by the server, which sees every
  session; browsers cannot report them (`422`). Only a salted IP hash and the network prefix are stored.
- **Why heartbeats, not sockets.** The reply also carries staff messages, the current deadline and
  the end notice, so one polling channel covers every live control. It works through proxies and
  needs no sticky sessions; 15 s latency is fine for proctoring.
- **Client hints.** `devtools_open` (viewport much smaller than the window, skipped under page
  zoom) and `vm_suspected` (software or hypervisor WebGL renderer) are hints, weighted low.

**ADR-22 · Live proctoring and staff actions.** `GET proctoring/live` lists started attempts in the
caller's job scope, with online status (heartbeat within 45 s), tab visibility, progress, the
current question, sessions, pending messages, risk and recent signals. The board refreshes every 5 s.
`POST assessment-invites/:id/proctoring/actions` needs write access and records every action in
`ats_proctor_actions` and the audit log.
- `warn`: delivered once, on the next heartbeat.
- `extend`: moves the deadline from whichever is later, the current deadline or now.
- `terminate`: records an `assessment_terminated` event, then submits and grades the saved answers.
- `identity`: stores `verified`, `mismatch` or `unclear` with the reviewer's name.
Closed attempts accept only `identity`.

**ADR-23 · Behaviour analytics.** The browser keeps counts per question: time while visible,
visits, keys, deletions, typed and pasted characters, and inter-key interval sums. It never keeps
keystrokes or text. Claimed time is clamped to the wall-clock gap between heartbeats (plus 5 s),
so a tampered client cannot inflate it. Each flag is reviewer context worth a few capped risk points:
- `fast_correct`: under 20% of the cohort median, with a cohort of at least 8; otherwise under
  3 s for a choice question or 45 s for a written answer. Easy questions are never flagged.
- `untyped_answer`: typed plus pasted characters are under half of the final answer's authored
  characters, for answers of 200+ characters.
- `mostly_pasted`: 70% or more of the answer was pasted.
- `even_rhythm`: inter-key gaps with a coefficient of variation below 0.2 over 150+ keys.

**ADR-24 · Code similarity.** At submit, each coding and SQL answer is normalised and fingerprinted
with winnowing (k = 5 tokens, window 4, FNV-1a) into `ats_code_fingerprints`. Normalisation strips
comments and maps identifiers, numbers and strings to placeholders, keeping keywords and operators.
- **Score.** Containment of shared fingerprints over the smaller answer, with the starter code's
  fingerprints removed. 0.6+ is "similar", 0.8+ a "near copy". Answers under 40 tokens are skipped.
- **Comparisons.** Up to 2,000 recent answers to the same question across the workspace, plus the
  reference solution (a close match suggests the answer key leaked).
- **On demand.** Analysis runs when the review opens, so earlier attempts also see later copies.
- **Names.** Other candidates are named only to recruiters with access.

**ADR-25 · Device, voice, screen and identity checks.** Every model runs in the browser from
self-hosted assets, pinned by SHA-256 in `scripts/vendor-mediapipe.mjs`.
- **Objects.** EfficientDet-Lite0 is limited to the COCO "cell phone", "book" and "laptop" classes and
  runs every 2 s. It fires after 2 sightings in 4 samples, with a 30 s cooldown per object, and takes
  a flagged still. About 22 ms per frame on a GPU.
- **Voice.** A WebAudio spectrum is read every 100 ms. Speech counts when the level is 12 dB above an
  adaptive noise floor with 55%+ of the energy at 300–3400 Hz. 3 s of speech within 5 s fires
  `voice_detected`. Audio is never recorded or uploaded.
- **Screen.** `getDisplayMedia` must return an entire monitor (`displaySurface === 'monitor'`). A still
  is kept at twice the webcam interval. Stopping the share raises `screen_share_stopped` and, when
  required, blocks the attempt until it is shared again.
- **Identity.** A camera photo of the candidate holding an ID is taken before start and uploaded as
  `id_document` (at most 3). MobileNet-V3 embeddings of frontal face crops every 10 s are compared
  with a reference built from the first three. Three misses in a row (cosine below 0.55) raise
  `face_mismatch`. This is labelled approximate, and only the reviewer's verdict counts.
- **Start rules.** `start` requires consent for every medium set to `required`.

**Domain rule · who withdrew.** `ats_applications.withdrawn_by` (`candidate` | `staff`) records
who closed an application.
- A candidate's withdrawal is final for staff: move and reject (single or bulk) return
  `409 APPLICATION_WITHDRAWN`, and the pipeline card is locked. Only re-applying reopens it.
- A withdrawal a recruiter recorded, by moving the card to the Withdrawn stage, stays reversible.
- Existing rows were backfilled from the audit trail.

**ADR-26 · Requisitions gate jobs, not the other way round.** A requisition is the approved
budget for headcount; jobs are how it is advertised (one requisition, many postings).
- **Approvals.** A sequential chain in `ats_requisition_approvals`. The default chain comes from
  program settings minus the submitter, and naming yourself is refused unless privileged. Only the
  current pending approver can decide, so the route gate is READ and the service checks the step.
- **Gate.** With `requireApproved`, `publish` refuses a job whose requisition is not approved or on
  hold. Unlinking a live job runs the same check, so the gate cannot be bypassed by editing.
- **Fill.** A 15-minute job marks a requisition `filled` once hires reach the headcount.

**ADR-27 · Referrals are credited once, and the referrer sees progress, not evaluation.**
- **Ownership.** The first referral of an email wins for `ownershipDays`. Re-referring someone in
  process, or within the window, records a `duplicate` row (auditable, never credited). Self-referral
  is refused.
- **Links.** `ats_referral_links` codes travel as `?ref=`. The careers beacon counts clicks, and an apply
  hook credits the link owner and sets the source to `referral`. Apply hooks run in the apply
  transaction, after tracking, so the referral overrides first-touch attribution.
- **Privacy.** The referrer sees `candidateFacingStatus` (the same wording the candidate sees), never
  the stage, notes or scores.
- **Bonus.** `pending` at hire, then `eligible` after `eligibleAfterDays` while still hired, or
  `forfeited` if the hire ends. HR moves eligible bonuses to approved and paid.

**ADR-28 · One contact gate for every outbound path.** `RecruitComms.send` reads
`contact_blocked` and `marketing_opt_out_at` for every message.
- A blocked person gets nothing: no email, portal notice or text. The communication is still logged
  as `skipped` with the reason.
- Marketing categories (`nurture`) also honour the unsubscribe.
- Seeded candidates are flagged `demo` by the seed's silence step, so new jobs (nurture, surveys, SLA
  alerts to staff) inherit the rule without knowing about seeds.
- Unsubscribe links point to a careers page that confirms with a POST, because mail scanners
  prefetch GET links.

**ADR-29 · Engagement tracking lives on the communication, and links are signed.**
- **Open pixel.** `t/o/{id}.{mac}.gif`.
- **Clicks.** `t/c/{id}?u=&s=`, where `s` is an HMAC over the id and the exact URL. The redirect only
  follows http(s) targets it signed itself, so it is not an open redirect. A forged pixel still returns
  an image, so nothing leaks.
- **Storage.** Counts are kept on `ats_communications`, not the outbox, which is purged after 30 days.
- **Instrumentation.** Only bare links in text are rewritten. Tags, existing anchors and unsubscribe
  links are left alone. Opens are indicative, since privacy proxies prefetch images.
- **Careers funnel.** Anonymous daily counters per job, source and kind. No IPs, cookies or personal
  data are stored. Unknown jobs are ignored, so the beacon cannot be used to plant rows.
- **Secret.** `LinkSigner` uses `RECRUIT_SECRETS_KEY`, falling back to a derivation of the JWT secret.

**ADR-30 · Blind review is enforced on the server.** `BlindReview.blinded` decides per viewer and
application.
- **Who is exempt.** Privileged users, and recruiters unless `includeRecruiters` is set.
- **When it applies.** The job is `on`, or `inherit` with the workspace switch on. The application has
  not reached the `revealAt` categories, and the viewer has not revealed it.
- **What is hidden.** Applications, candidates, compare and pipeline cards replace the name with a
  stable alias, null the contact fields, links and photo, drop education when configured, and empty
  resumes. Resume downloads return `409 BLIND_REVIEW`.
- **Reveal.** Needs a reason, is per viewer, and is audited and written to the timeline.

**ADR-31 · Diversity data is collected for reporting and nothing else.**
- **Storage.** Self-ID lives in `ats_diversity_responses`, keyed by application. It is never joined into
  application or candidate reads.
- **Access.** Reports need `people.recruit.diversity`, which manager, recruiter and hiring-manager roles
  are denied by prefix. Every report view is audited.
- **Suppression.** Cells under `minGroupSize` are suppressed, and so is a small group's selection rate,
  which prevents re-identification by subtraction.
- **Adverse impact.** A group is flagged when its selection rate is below 4/5 of the best group's.
  "Decline" is excluded from the comparison.
- **Candidate control.** The candidate can change or withdraw an answer at any time, and erasure deletes
  it.

**ADR-32 · Checks keep evidence without keeping more personal data than needed.**
- **Background checks.** These start with a consent page (`checks/background/:token`, 14 days), and
  declining cancels the check. Providers sit behind `BackgroundProvider`; `manual` records results by
  hand. Adjudication `pre_adverse` starts a 5-day dispute window before `adverse` is allowed.
- **References.** The referee is mailed directly, outside the candidate's communications, with a
  single-use token (10 days). The candidate cannot be their own referee. The privacy export lists
  reference requests but not the referee's answers.
- **Erasure.** References are deleted. Background checks keep their status and dates as evidence the
  process was followed, but lose the notes, summary and consent name.

**ADR-33 · SLAs track episodes, not items.**
- **Episodes.** A breach is unique on (policy, entity, `started_at`). The application that idles again
  after moving opens a new breach, and the old one resolves when its `started_at` no longer matches.
  Timestamps cross the JSON boundary as text to keep microsecond precision.
- **Notifications.** Owners get one digest per run. Feedback breaches go to the interviewers still
  missing feedback. Escalation goes to recruiting admins and the job's hiring manager.

### 8.3 Known limits and roadmap

- **Rooms need affinity to scale out.** With several API instances, route `/interview` by interview id
  (or rely on client retries) so participants reach the owner. A crashed owner's rooms move after the
  30 s lease, and waiting-room admissions are re-done because they are in memory.
- **Media uses a WebRTC mesh.** Panels larger than about 4 participants should switch
  `INTERVIEW_MEDIA_MODE` to an SFU such as LiveKit.
- **Texts are one-way and at-least-once.** Replies other than STOP/START (English keywords) are
  ignored; two-way candidate chat, WhatsApp templates and per-country sender registration
  (US A2P 10DLC, India DLT) are operational work on the provider side, not in this module.
- **Room files are not virus-scanned.** Uploads are type- and content-checked, never executed
  or rendered on the API origin; an antivirus scan (e.g. ClamAV) belongs between staging and
  sharing if policy requires it. A file removed over HTTP after the interview is not pushed to
  open rooms; participants see it on their next load.
- **Assessment analytics read current question text.** Option labels and titles come from the
  question as it is now; editing a question after candidates took it changes the labels but not
  the stored answers. Statistics use the 5,000 most recent graded attempts.
- **Proctoring is a deterrent, not proof.** Several things are not detected: a person outside the
  camera's view, a virtual camera, a phone held below the frame, or whispered help below the voice
  threshold. The head-turn estimate is horizontal only, and `screen.isExtended` exists only in
  Chromium. Signals are context for a reviewer, which is why they never change a score.
- **Identity matching is approximate.** Generic image embeddings are not face recognition. Lighting,
  glasses or a new haircut can produce `face_mismatch`, so only the reviewer's verdict counts. Mobile
  browsers cannot share a whole screen, so required screen sharing needs a desktop browser.
- **Similarity has honest matches.** Short or textbook problems converge on the same code. A high
  score means "read both answers", not "copied".
- **Seeded data is for demos and load checks.** Run it on a non-production workspace; `--reset`
  removes it. Analytics over the seeded workspace include the simulated candidates.
- **Mail is at-least-once.** Add a provider idempotency key (the outbox id) if the SMTP provider
  supports one.
- **Webhook latency** is bounded by the 5 s dispatch poll. `LISTEN/NOTIFY` could make it near
  real-time without changing the delivery guarantees.
- **Privacy covers the recruiting module.** Data copied into HRMS on hire, application logs and
  database backups follow their own retention; backups age out on the backup schedule.
- **Background-check providers are a port.** Only the manual provider ships; a Checkr / HireRight
  adapter implements `BackgroundProvider` (start + webhook) without changing the workflow.
- **Email opens are indicative.** Apple Mail Privacy Protection and corporate scanners prefetch
  pixels and links; click counts are the stronger signal.
- **Deploy order.** Migrations must run before new code starts. Background jobs degrade gracefully
  (logged and retried) if tables are missing, but request paths that write events will fail.

### 8.4 Operational scripts

| Script | Purpose |
| --- | --- |
| `scripts/recruit-ops-status.ts` | Outbox and job-lease snapshot (read-only) |
| `scripts/recruit-webhook-roundtrip.ts` | Live end-to-end webhook check against a local receiver (cleans up after itself) |
| `scripts/interview-room-handshake.ts` | Verifies structured handshake rejections on `/interview` |
| `scripts/recruit-sql-check.ts` | Validates shared SELECT fragments against the schema |
| `scripts/platform-idempotency-check.ts` | Postgres idempotency store: single winner under concurrency, replay, lease takeover with fencing, purge |
| `GET /metrics`, `GET /health/ready` | Prometheus scrape and load-balancer readiness (see ADR-11) |
| `scripts/platform-rate-limit-check.ts` | Two Redis limiter instances share one quota exactly under concurrency |
| `scripts/recruit-journey-check.ts` | Whole hiring journey + access-control and isolation checks over HTTP, rolled back (`npm run check:journey`) |
| `scripts/recruit-calendar-check.ts` | Calendar sync end-to-end against an in-memory provider: OAuth, tokens, events, busy import, failures (`npm run check:calendar`) |
| `scripts/recruit-messaging-check.ts` | Candidate texts end-to-end with the real Twilio adapter over a fake transport: consent, limits, receipts, STOP/START, quiet hours, failures (`npm run check:messaging`) |
| `scripts/recruit-analytics-check.ts` | Team and process analytics against seeded data: workload, turnaround, time to fill, approvals, drop-off, access and exports (`npm run check:analytics`) |
| `scripts/recruit-assessment-analytics-check.ts` | Assessment analytics against real candidate attempts: funnel, scores, question flags, distractors, reliability, outcomes, benchmark, access and exports (`npm run check:assessment-analytics`) |
| `scripts/recruit-room-files-check.ts` | Interview-room file sharing through the real socket gateway: staging, content checks, channels, downloads, removal, purge, export and erasure (`npm run check:room-files`) |
| `scripts/seed-recruit-demo.ts` | Seed a workspace with the question bank and 100k simulated candidates; `--reset` removes a run, `--silence` re-silences one (`npm run seed:recruit`) |
| `scripts/recruit-scale-check.ts` | Times every staff screen against a budget on the seeded workspace; `--profile` prints the slowest SQL (`npm run check:scale`) |
| `scripts/recruit-outbox-status.ts` | Pending/failed/sent mail by category and recipient domain, no addresses (read-only) |
| `scripts/recruit-proctoring-check.ts` | Proctoring end-to-end through the real routers: consent gate, stills, spacing, sniffing, signals, risk, review, audit, retention, erasure (`npm run check:proctoring`) |
| `scripts/recruit-proctoring-live-check.ts` | Proctoring second wave: screen/ID consent gate, heartbeats and activity, tab takeover and lock-out, device change, screen/ID/object stills, live board, warn/extend/end/identity actions, cross-candidate and reference code similarity, behaviour flags, scoping, erasure (`npm run check:proctoring-live`) |
| `scripts/recruit-privacy-check.ts` | Data-map coverage against the live schema + a seeded erasure/export roundtrip (rolled back) |
| `scripts/recruit-programs-check.ts` | Hiring programs end to end (77 checks): requisition gate, referrals and links, attribution, careers funnel, email open/click, blind review and reveal, self-ID and report access, background consent and references, pools, nurture and unsubscribe, SLA episodes, surveys, contact blocking, erasure (`npm run check:programs`) |
