# Holqen HR Platform — Linkage Audit & Feature Checklist

Scope: the People (HR) module in `zinx-node-backend` and `holqen-frontend`. Everything is additive; nothing
existing is removed. Legend: **[x]** shipped and verified · **[~]** partly there · **[ ]** planned.

## 1. Design rules every feature follows

| Concern | Rule |
| --- | --- |
| Cross-module effects | Registries, never direct calls between modules: `workflowHooks` (task gates), `exitParticipants` (what a leaver hands back), `approvalSources` (what waits on a decision). A module plugs in from its composition root. |
| One person, one profile | Every screen that shows a person links to `people/employees/:id` (`EmployeeLink`). The profile pulls the person's links from every module (`employees/:id/overview`, `employees/:id/timeline`). |
| Access | Route gate = module slug (or `requireAny` for self-service slugs), service = ownership/HR/manager scope. Managers act on direct reports only; pay is HR + self only. |
| Writes | One `UnitOfWork` transaction per command; reads that must see that transaction's writes go through `tx.query`, never the global ORM manager. |
| Time-based effects | Approved-but-future changes (exits, transfers, promotions) are applied by the hourly People job, idempotently. |
| Verification | `npm run check:lifecycle` runs the real services against the database inside a rolled-back sandbox; nothing is delivered. |

## 2. Linkage audit (what talks to what)

| From → To | Status |
| --- | --- |
| Hire (ATS offer) → employee → onboarding started | [x] honest hire report (`onboardingStarted`, workflow id, reason) |
| Any new employee / import → onboarding | [x] default templates seeded on first use |
| Onboarding complete → employee active + sign-in enabled | [x] |
| Offboarding complete → exit (status, sign-in, membership, sessions) | [x] today or scheduled for the last working day |
| Exit → direct reports, teams, projects, tasks, contracts, benefits, rota, future leave, settlement follow-ups | [x] one exit report on the process |
| Leave approved / cancelled → attendance register | [x] |
| Attendance analytics → leave days + leavers | [x] absent = expected − present − leave, capped at leave date |
| Transfer / promotion approved → employee department / designation / pay | [x] on the effective date |
| Location delete → blocked while open transfers target it | [x] |
| Teams ↔ projects ↔ tasks access | [x] team members can open linked projects and their tasks |
| Task / project / team members → People profile | [x] |
| Task → log time on it (timesheets) | [x] |
| Employees (self-service) → their own onboarding/offboarding tasks | [x] fixed: routes accepted only the HR slug |
| Equipment-return task → blocked while assets are still assigned | [x] |
| Profile → lifecycle, time & leave, work, assets & documents, history, account | [x] |
| Everything waiting on a decision → one inbox | [x] `GET people/approvals`, `/people/approvals` |
| Nav entries → pages | [x] Policies and Learning pages added (they 404'd) |

## 3. Feature catalog

### 3.1 Core HR & directory
- [x] Employee CRUD, import from workspace members, CSV export (all rows, paged)
- [x] Departments, designations, locations, org chart, holidays
- [x] Employee profile: details, direct reports, lifecycle/time/work/holdings/history/account tabs
- [x] Start offboarding from the profile (pre-filled)
- [x] People links from every list (leave, attendance, expenses, goals, reviews, overtime, timesheets, compensation, benefits, probation, transfers, promotions, workflows)
- [x] Custom employee fields (per-workspace schema, validated; edited on the profile) — `/people/custom-fields`
- [ ] Dependents, bank accounts, education, prior employment, certifications on the profile
- [ ] Effective-dated job history (position, grade, cost centre) with "as of" queries
- [x] Bulk actions: manager / department / designation / type / shift / title for many employees, dry-run preview, history — `/people/bulk-updates`
- [ ] Duplicate detection on create/import (email, phone, national id)
- [x] Profile change requests (employee proposes, HR approves in the approvals inbox) — `/people/change-requests`
- [x] Birthdays, work anniversaries and new joiners — `/people/celebrations`
- [x] People search (name, email, code, title, department, skill) — `/people/search`
- [ ] Employee ID card / QR badge

### 3.2 Lifecycle
- [x] Onboarding & offboarding templates, processes, task review/skip/reassign, reminders, documents
- [x] Process detail pages with HR actions and the exit report
- [x] Transfers, promotions, probation (with effective-dated application)
- [x] Approvals inbox covers workflow task reviews
- [x] Pre-boarding: upcoming joiners, welcome pack with checklist, buddy pairing — `/people/preboarding`, `/people/preboarding/me`
- [x] Buddy assignment with check-ins — `/people/buddies`
- [x] Exit interview questionnaire, exit NPS and reasons; scheduled from the offboarding process — `/people/exit-interviews`
- [x] Full & final settlement worksheet (salary, leave encashment, loans, assets, expenses) with approval — `/people/settlements`
- [ ] Rehire eligibility and alumni records
- [ ] Confirmation letters on probation completion (document generation)
- [x] Policy-acknowledgment / training tasks link to a policy or course and complete themselves (linked from the process page)

### 3.3 Time & attendance
- [x] Clock in/out, breaks, QR/biometric check-in, devices, live board, manager dashboard
- [x] Corrections, anomalies + scan, auto-close, analytics, reports, export
- [x] Shifts, rota, swaps; overtime requests; timesheets with project/task picker
- [x] Leave on the register; leavers excluded after their last day
- [ ] Geofenced check-in per location
- [ ] Rota planner (drag & drop week view) with coverage warnings
- [ ] Timesheet ↔ attendance variance approvals
- [ ] Overtime auto-detection from attendance → request draft

### 3.4 Leave
- [x] Types, policies, entitlements, requests, balances, ledger, accruals, carry-forward, encashment, comp-off, expiry reminders, calendar, analytics
- [x] Approvals inbox covers leave, comp-off and encashments
- [ ] Team leave calendar conflicts warning at request time
- [ ] Leave delegation (approver out of office → delegate)
- [ ] Half-day / hourly leave for hourly workers

### 3.5 Pay & benefits
- [x] Compensation records with approval, payroll runs and lines, benefits plans and enrollments, expenses
- [x] Approvals inbox covers expenses
- [x] Pay grades with min/mid/max, designation mapping and compa-ratio — `/people/pay-grades`
- [x] Loans and salary advances with amortised schedules, payroll recovery, settlement recovery — `/people/loans`
- [~] Printable payslips with earnings, deductions and loan recoveries — `/people/payslips` (tax declarations planned)
- [x] Travel requests with advances; closing a trip files the expense — `/people/travel`
- [ ] Merit / bonus cycles with budgets

### 3.6 Performance & growth
- [x] Reviews, goals, feedback; learning courses with enroll/complete; policies with acknowledgement
- [x] Policies and Learning pages; employee hub tiles
- [x] Timeline shows reviews, completed goals, courses and acknowledged policies
- [x] 1:1s with agenda, shared and private notes, action items — `/people/one-on-ones`
- [x] Recognition wall with badges, cheers and leaderboard — `/people/recognition`
- [x] Skills catalog, role requirements, matrix and gaps (self-rated, manager-verified) — `/people/skills`
- [x] Succession plans with readiness and skill-match suggestions — `/people/succession`
- [x] Auto-assign rules for policies and courses (by department / designation / new hires) — `/people/auto-assign`
- [ ] 360° reviews with anonymous peer feedback

### 3.7 Employee relations & compliance
- [x] HR requests, compliance items, contracts, assets, engagement surveys
- [x] Approvals inbox lists open HR requests for HR
- [x] Grievance and disciplinary cases with internal notes and outcomes — `/people/cases`
- [x] Letter templates with merge fields, preview, issue and revoke — `/people/letters`
- [x] Document expiry scan → compliance items (button on Compliance)
- [x] Audit trail, workspace-wide and per employee (profile tab) — `/people/audit`

### 3.8 Planning & analytics
- [x] Headcount, manpower planning, People dashboard, recruiting analytics
- [x] Attrition, tenure, exit reasons and span-of-control analytics — `/people/workforce-analytics`
- [x] Headcount budget vs actual (incl. joiners and open requisitions) — `/people/headcount-budget`
- [ ] Scheduled HR reports by email

## 4. HR suite linkage (this round)

- Employee profile → HR record tabs: personal details, custom fields, skills and gaps, letters, loans, payslips, recognition, audit.
- Offboarding process → schedule exit interview / draft settlement (both tied to the workflow so its tasks complete).
- Approvals inbox → profile changes, loans, travel, settlements (list caches refresh on decide).
- Employee hub → payslips, letters, profile changes, celebrations, recognition, 1:1s, skills, loans, travel, concerns, buddy,
  welcome pack (before start date) and an "Assigned to you" list of policies and courses.
- Workflow task rows now return `linkKind`, `linkId`, `linkTitle` (own link, else the template task's).
- Verification: `check:hr-suite` 47/47, `check:lifecycle` 28/28, People/recruit/platform suites 351 passed (+6 expected fail),
  backend and frontend `tsc` clean, eslint clean on new and changed frontend files.

## 5. Verification (previous round)

- Backend: `tsc` clean (excluding the separate supply workstream); People, recruiting and platform suites 300/300 (+4 expected fail);
  `check:lifecycle` 28/28 including the approvals inbox (every source's SQL) and the timeline.
- Frontend (`holqen-frontend`): `tsc` clean; eslint clean on new and changed files.
- Not verified here: suites for finance/sales/service/insights/project-accounting fail with HTTP 500 because another
  team's migrations (`1740000021300`–`1740000022100`) are not applied to the test database.
