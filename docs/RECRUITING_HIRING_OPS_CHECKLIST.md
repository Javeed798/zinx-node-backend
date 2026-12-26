# Recruiting — Hiring Operations Checklist

Additive round on top of the recruiting platform (`src/recruit`). Nothing existing is removed.
Legend: **[x]** shipped and verified.

## 1. Audit — what was already in place

| Area | Status |
|---|---|
| Live interview room: video (WebRTC over Socket.IO `/interview`), waiting room, lock, mute, hand raise | [x] |
| Live coding: shared CRDT editor (Yjs), run code in the sandbox runner, coding questions, observers read-only | [x] |
| Room chat (everyone / panel-only), shared files, private interviewer notes, scorecard in the room | [x] |
| Recordings with consent, retention, access log | [x] |
| Candidate room link (`/interview/:id?t=`), `.ics` invites, reminders, reschedule, Google/Microsoft calendar sync | [x] |
| Self-scheduling links, team availability, conflicts | [x] |
| Assessments: question bank, coding judge, invites (resend / extend / cancel), grading, analytics | [x] |
| Live proctoring dashboard, snapshots, integrity analysis, proctor actions | [x] |
| Offers with approvals and candidate links; hire → employee + onboarding | [x] |
| Requisitions, referrals, talent pools + nurture, SLAs, surveys, diversity, background / reference checks | [x] |
| Careers site, candidate portal, job alerts, SMS, webhooks, privacy (export / erase) | [x] |

Gaps found: no way to bring an **external panelist** or stakeholder into a live room without a workspace
account, no **live board** of interviews in progress, no **structured interview kits**, no **debrief**
to close a loop on panel feedback, stage changes can only send an email (no **automations**), no
**recruiter tasks**, no **job templates**, no **job-board feed**.

## 2. This round

### 2.1 Live interviews
- [x] Guest panelist / stakeholder links: named, role (interviewer / observer), expiring, revocable, optional email.
      Tokens are random (hash stored); they travel the same `?t=` path as the candidate link, so the room,
      lobby pre-check and file sharing work unchanged. Guests always wait for the host to admit them and
      never see candidate contact details or internal ids.
- [x] Guest feedback: an external interviewer submits a scorecard from their link; it shows in the debrief.
- [x] Share panel per interview: candidate link, panel link, guest links (copy / revoke / resend).
- [x] Live board: interviews live now and starting within 30 minutes, with who is in the room, waiting,
      coding / recording state (from the room gateway on this instance), and one-click join as observer.

### 2.2 Structure & decisions
- [x] Interview kits: reusable question guides (competency, guidance, time box) + scorecard criteria.
      Apply to an interview (copies criteria into its scorecard); the room shows the kit to the panel;
      the panel ticks questions off with notes (kit progress).
- [x] Debriefs per application: open (optional time), each panelist votes (strong yes … strong no) with
      a note, summary of submitted scorecards (internal + guest), recruiter records the decision
      (advance / hire / hold / reject) — recorded on the application timeline.

### 2.3 Automation & productivity
- [x] Pipeline automations: when an application enters a stage (by category or key, optionally one job),
      after an optional delay: send an assessment, send a self-scheduling link, add to a talent pool,
      create a recruiter task, notify the hiring team, tag the application. Runs with the permissions of
      the person who created the rule; skipped if the candidate already left the stage; every run logged.
- [x] Recruiter tasks: follow-ups with due dates on a candidate / application, mine / team / overdue,
      created by hand or by automations.
- [x] Job templates: save a job's description, requirements, scorecard, interview plan and questions;
      create a new job from a template.
- [x] Job-board feed: public XML (Indeed-style) and JSON feed of a company's published jobs.

## 3. Design notes
- New code lives in `src/recruit/ops/` (one service per concern) and one migration
  (`1740000023150-recruiting-hiring-ops`), applied with `scripts/migrate-one.ts`.
- Automations consume `ats_application_events` through a cursor (no change to the applications
  service); runs are idempotent on (rule, event) and claimed with `SKIP LOCKED`.
- Room presence is in-memory per API instance (rooms have a single owner); the board falls back to the
  persisted `room_status` when the room lives on another instance.

## 4. Where it lives

| Feature | API (`/api/v1/workspaces/:wid/people/recruit`) | UI (`/people/recruiting`) |
|---|---|---|
| Share & guest links | `interviews/:id/share`, `interviews/:id/guests`, `interview-guests/:id/reissue`, `DELETE interview-guests/:id` | Interview drawer → **Share & guests** |
| Guest scorecard | public `GET/POST /api/v1/careers/interview-guest/:token[/feedback]` | `/interview-guest/:token`, **Open my scorecard** in the room |
| Live board | `live` | **Live** tab |
| Interview kits | `interview-kits`, `interviews/:id/kit`, `interviews/:id/kit-progress` | **Interview kits** tab, drawer → **Kit**, room → **Interview kit** panel |
| Debriefs | `applications/:id/debrief`, `/debrief/vote`, `/debrief/decision` | Application → **Debrief** |
| Automations | `automations`, `automations/runs`, `automations/runs/:id/retry` (job `recruit.automations`, every 30 s) | **Automations** tab |
| Recruiter tasks | `tasks` | **Tasks** tab, application → **Tasks** |
| Job templates | `job-templates`, `job-templates/:id/jobs`, `jobs/:id/save-as-template` | Jobs → **Templates**, job menu → **Save as template** |
| Job feed | public `/api/v1/careers/feeds/:slug.xml` · `.json` | listed on the templates page |

## 5. Verification
- `npm run check:recruit-ops` — 52/52 end-to-end checks (share, guest join / admit / redaction, live board,
  kits, guest scorecard, revoke / reissue, debriefs, automations, tasks, templates, feeds).
- Existing suites still green: `vitest test/recruit` (222), room-files, programs and journey checks.
- Backend `tsc` clean; frontend `tsc` clean and eslint clean on every new file.
