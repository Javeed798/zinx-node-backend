import type { z } from 'zod';

import { ConflictError } from '../errors/conflict-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { optionalPage, pageMeta } from '../http/page.js';
import { pagedQuery } from '../platform/sql/paged.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { Actor } from '../types/actor.js';
import { peopleEvents } from '../services/people/people-events.js';
import {
  EMPLOYEE_NAME,
  HR_SLUGS,
  canSee,
  employeeRef,
  hrScope,
  money,
  newId,
  one,
  pageUrl,
  recordAudit,
  requireHr,
  requireSee,
  requireSelf,
  visibleIds,
  type HrDeps,
  type HrScope,
} from './kit.js';
import type {
  buddyBody,
  buddyPatch,
  checkinBody,
  exitInterviewBody,
  exitInterviewComplete,
  listQuery,
  settlementBody,
  settlementPatch,
  taskLinkBody,
  welcomePackBody,
} from './schemas.js';

const ANNUALIZE: Record<string, number> = { weekly: 52, biweekly: 26, monthly: 12, annual: 1 };
const WORKING_DAYS_PER_YEAR = 260;

type SettlementLine = { kind: 'earning' | 'deduction'; category: string; label: string; amount: number; source: string; refId: string | null };

/**
 * Lifecycle extras around onboarding / offboarding: pre-boarding welcome packs, buddies,
 * exit interviews and the full & final settlement worksheet (built from leave balances, loans,
 * unreturned assets, travel advances and unpaid expenses), plus links that let workflow tasks
 * complete themselves.
 */
export class LifecycleHrService {
  constructor(private readonly deps: HrDeps) {}

  // --- Pre-boarding ---------------------------------------------------------------------------
  /** Joiners who have not finished onboarding (or start in the future), with their onboarding progress. */
  async upcomingJoiners(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.preboarding));
      const items = await tx.query(
        `SELECT e.id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", e.email, e.job_title AS "jobTitle", e.status,
                to_char(e.join_date, 'YYYY-MM-DD') AS "joinDate", (e.join_date - current_date)::int AS "daysToJoin",
                w.id AS "onboardingId", w.status AS "onboardingStatus", w.progress AS "onboardingProgress",
                p.id AS "packId", coalesce(p.is_published, false) AS "packPublished",
                b.buddy_employee_id AS "buddyId", ${EMPLOYEE_NAME('be')} AS "buddyName"
           FROM peo_employees e
           LEFT JOIN LATERAL (
             SELECT id, status, progress FROM peo_workflows
              WHERE employee_id = e.id AND kind = 'onboarding' AND deleted_at IS NULL AND status <> 'cancelled'
              ORDER BY created_at DESC LIMIT 1) w ON true
           LEFT JOIN peo_welcome_packs p ON p.employee_id = e.id
           LEFT JOIN peo_buddy_assignments b ON b.employee_id = e.id AND b.status = 'active'
           LEFT JOIN peo_employees be ON be.id = b.buddy_employee_id
          WHERE e.workspace_id = $1 AND e.deleted_at IS NULL
            AND (e.status = 'pending' OR e.join_date > current_date OR (w.status IS NOT NULL AND w.status <> 'completed'))
            AND e.status NOT IN ('terminated', 'inactive')
          ORDER BY e.join_date`,
        [workspaceId],
      );
      return { items };
    });
  }

  async getPack(actor: Actor, workspaceId: string, employeeId: string | 'me') {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.preboarding);
      const id = employeeId === 'me' ? requireSelf(scope) : employeeId;
      requireSee(scope, id);
      const pack = await this.pack(tx, workspaceId, id);
      if (!scope.isHr && pack !== null && !pack.isPublished) return { pack: null, employee: await employeeRef(tx, workspaceId, id) };
      return { pack, employee: await employeeRef(tx, workspaceId, id), canEdit: scope.isHr };
    });
  }

  async savePack(actor: Actor, workspaceId: string, employeeId: string, input: z.infer<typeof welcomePackBody>) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.preboarding);
      requireHr(scope);
      const employee = await employeeRef(tx, workspaceId, employeeId);
      if (input.contactEmployeeId) await employeeRef(tx, workspaceId, input.contactEmployeeId);
      const before = await this.pack(tx, workspaceId, employeeId);
      await tx.query(
        `INSERT INTO peo_welcome_packs (id, workspace_id, employee_id, first_day_at, first_day_location, message, contact_employee_id, checklist, is_published, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (employee_id) DO UPDATE SET first_day_at = EXCLUDED.first_day_at, first_day_location = EXCLUDED.first_day_location,
           message = EXCLUDED.message, contact_employee_id = EXCLUDED.contact_employee_id, checklist = EXCLUDED.checklist,
           is_published = EXCLUDED.is_published, updated_at = now()`,
        [
          newId(),
          workspaceId,
          employeeId,
          input.firstDayAt ?? null,
          input.firstDayLocation ?? null,
          input.message ?? null,
          input.contactEmployeeId ?? null,
          JSON.stringify(input.checklist),
          input.isPublished,
          actor.userId,
        ],
      );
      if (input.isPublished && !before?.isPublished && employee.userId) {
        await this.deps.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: 'preboarding.welcome',
          title: 'Your welcome pack is ready',
          body: 'Everything you need for your first day.',
          actionUrl: pageUrl(scope, 'preboarding/me'),
          actorId: actor.userId,
        });
      }
    });
    return this.getPack(actor, workspaceId, employeeId);
  }

  /** The joiner ticks their own checklist items. */
  async toggleChecklist(actor: Actor, workspaceId: string, index: number, done: boolean) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.preboarding);
      const employeeId = requireSelf(scope);
      const pack = await this.pack(tx, workspaceId, employeeId);
      if (!pack?.isPublished) throw new ValidationError({ pack: 'No welcome pack has been shared with you yet' });
      const list = pack.checklist;
      if (!list[index]) throw new ValidationError({ index: 'No such checklist item' });
      list[index] = { ...list[index], done };
      await tx.query(`UPDATE peo_welcome_packs SET checklist = $2, updated_at = now() WHERE employee_id = $1`, [employeeId, JSON.stringify(list)]);
    });
    return this.getPack(actor, workspaceId, 'me');
  }

  // --- Buddies --------------------------------------------------------------------------------------
  async listBuddies(actor: Actor, workspaceId: string, query: z.infer<typeof listQuery>) {
    return this.deps.sql.read(async (tx) => {
      const paging = optionalPage(query);
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.buddies);
      const ids = visibleIds(scope);
      const { rows: items, total } = await pagedQuery(
        tx,
        `SELECT b.id, b.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName",
                b.buddy_employee_id AS "buddyEmployeeId", ${EMPLOYEE_NAME('bd')} AS "buddyName",
                to_char(b.starts_on, 'YYYY-MM-DD') AS "startsOn", to_char(b.ends_on, 'YYYY-MM-DD') AS "endsOn", b.status, b.goals,
                (SELECT count(*)::int FROM peo_buddy_checkins c WHERE c.assignment_id = b.id) AS "checkins",
                (SELECT max(c.created_at) FROM peo_buddy_checkins c WHERE c.assignment_id = b.id) AS "lastCheckinAt",
                (SELECT round(avg(c.mood), 1)::float FROM peo_buddy_checkins c WHERE c.assignment_id = b.id) AS "avgMood"
           FROM peo_buddy_assignments b
           JOIN peo_employees e ON e.id = b.employee_id
           JOIN peo_employees bd ON bd.id = b.buddy_employee_id
          WHERE b.workspace_id = $1 AND ($2::text IS NULL OR b.status = $2)
            AND ($3::uuid[] IS NULL OR b.employee_id = ANY($3) OR b.buddy_employee_id = ANY($3))
          ORDER BY (b.status = 'active') DESC, b.starts_on DESC LIMIT 300`,
        [workspaceId, query.status ?? null, ids],
        paging,
      );
      return { items, ...pageMeta(paging, total), isHr: scope.isHr };
    });
  }

  async assignBuddy(actor: Actor, workspaceId: string, input: z.infer<typeof buddyBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.buddies);
      if (!scope.isHr && !scope.reportIds.includes(input.employeeId)) requireHr(scope, 'HR or the manager assigns buddies');
      if (input.employeeId === input.buddyEmployeeId) throw new ValidationError({ buddyEmployeeId: 'Choose someone other than the joiner' });
      const employee = await employeeRef(tx, workspaceId, input.employeeId);
      const buddy = await employeeRef(tx, workspaceId, input.buddyEmployeeId);
      if (buddy.status !== 'active') throw new ValidationError({ buddyEmployeeId: 'The buddy must be an active employee' });
      await tx.query(`UPDATE peo_buddy_assignments SET status = 'completed', ends_on = coalesce(ends_on, current_date), updated_at = now()
                       WHERE employee_id = $1 AND status = 'active'`, [input.employeeId]);
      const id = newId();
      await tx.query(
        `INSERT INTO peo_buddy_assignments (id, workspace_id, employee_id, buddy_employee_id, starts_on, ends_on, goals, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, workspaceId, input.employeeId, input.buddyEmployeeId, input.startsOn, input.endsOn ?? null, input.goals ?? null, actor.userId],
      );
      for (const [who, other, text] of [
        [buddy, employee, `You are ${employee.name}'s onboarding buddy.`],
        [employee, buddy, `${buddy.name} is your onboarding buddy.`],
      ] as const) {
        if (!who.userId) continue;
        await this.deps.notifier.notify(tx, {
          userId: who.userId,
          workspaceId,
          kind: 'buddy.assigned',
          title: 'Buddy assigned',
          body: text,
          actionUrl: pageUrl(scope, 'buddies'),
          metadata: { assignmentId: id, otherEmployeeId: other.id },
          actorId: actor.userId,
        });
      }
      await recordAudit(tx, { workspaceId, employeeId: input.employeeId, actorUserId: actor.userId, action: 'buddy.assigned', entity: 'buddy', entityId: id, summary: `Buddy: ${buddy.name}` });
      return { id };
    });
  }

  async updateBuddy(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof buddyPatch>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.buddies);
      const row = await this.buddy(tx, workspaceId, id);
      if (!scope.isHr && !scope.reportIds.includes(row.employeeId)) requireHr(scope);
      await tx.query(
        `UPDATE peo_buddy_assignments SET status = coalesce($2, status), ends_on = CASE WHEN $3::boolean THEN $4::date ELSE ends_on END,
                goals = CASE WHEN $5::boolean THEN $6 ELSE goals END, updated_at = now() WHERE id = $1`,
        [id, input.status ?? null, input.endsOn !== undefined, input.endsOn ?? null, input.goals !== undefined, input.goals ?? null],
      );
      return { id };
    });
  }

  async checkins(actor: Actor, workspaceId: string, id: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.buddies);
      const row = await this.buddy(tx, workspaceId, id);
      this.assertBuddyParty(scope, row);
      const items = await tx.query(
        `SELECT c.id, c.mood, c.notes, c.created_at AS "createdAt", c.author_employee_id AS "authorId", ${EMPLOYEE_NAME('a')} AS "authorName"
           FROM peo_buddy_checkins c LEFT JOIN peo_employees a ON a.id = c.author_employee_id
          WHERE c.assignment_id = $1 ORDER BY c.created_at DESC`,
        [id],
      );
      return { items };
    });
  }

  async addCheckin(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof checkinBody>) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.buddies);
      const row = await this.buddy(tx, workspaceId, id);
      this.assertBuddyParty(scope, row);
      if (row.status !== 'active') throw new ConflictError('BUDDY_CLOSED', 'This buddy pairing has ended');
      await tx.query(`INSERT INTO peo_buddy_checkins (id, assignment_id, author_employee_id, mood, notes) VALUES ($1,$2,$3,$4,$5)`, [
        newId(),
        id,
        scope.selfEmployeeId,
        input.mood ?? null,
        input.notes,
      ]);
    });
    return this.checkins(actor, workspaceId, id);
  }

  // --- Exit interviews --------------------------------------------------------------------------------
  async listExitInterviews(actor: Actor, workspaceId: string, query: z.infer<typeof listQuery>) {
    return this.deps.sql.read(async (tx) => {
      const paging = optionalPage(query);
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.exitInterviews);
      const ids = scope.isHr ? null : scope.selfEmployeeId ? [scope.selfEmployeeId] : [];
      const { rows: items, total } = await pagedQuery(
        tx,
        `SELECT x.id, x.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", x.workflow_id AS "workflowId", x.status,
                x.scheduled_at AS "scheduledAt", x.exit_type AS "exitType", x.primary_reason AS "primaryReason", x.reason_detail AS "reasonDetail",
                x.would_rehire AS "wouldRehire", x.would_recommend AS "wouldRecommend", x.ratings, x.feedback, x.completed_at AS "completedAt",
                to_char(e.leave_date, 'YYYY-MM-DD') AS "leaveDate", d.name AS department
           FROM peo_exit_interviews x JOIN peo_employees e ON e.id = x.employee_id
           LEFT JOIN cfg_options d ON d.id = e.department_id
          WHERE x.workspace_id = $1 AND ($2::text IS NULL OR x.status = $2) AND ($3::uuid[] IS NULL OR x.employee_id = ANY($3))
          ORDER BY (x.status = 'scheduled') DESC, coalesce(x.completed_at, x.scheduled_at, x.created_at) DESC LIMIT 300`,
        [workspaceId, query.status ?? null, ids],
        paging,
      );
      return { items, ...pageMeta(paging, total), isHr: scope.isHr, summary: scope.isHr ? await this.exitSummary(tx, workspaceId) : null };
    });
  }

  async scheduleExitInterview(actor: Actor, workspaceId: string, input: z.infer<typeof exitInterviewBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.exitInterviews);
      requireHr(scope);
      const employee = await employeeRef(tx, workspaceId, input.employeeId);
      const open = await tx.query(`SELECT 1 FROM peo_exit_interviews WHERE employee_id = $1 AND status = 'scheduled'`, [input.employeeId]);
      if (open.length > 0) throw new ConflictError('EXIT_INTERVIEW_OPEN', 'An exit interview is already scheduled for this person');
      const workflowId = input.workflowId ?? (await this.openOffboarding(tx, input.employeeId));
      const id = newId();
      await tx.query(
        `INSERT INTO peo_exit_interviews (id, workspace_id, employee_id, workflow_id, scheduled_at, interviewer_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$6)`,
        [id, workspaceId, input.employeeId, workflowId, input.scheduledAt ?? null, actor.userId],
      );
      if (employee.userId) {
        await this.deps.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: 'exit_interview.scheduled',
          title: 'Exit interview',
          body: 'HR would like to hear about your experience. You can also fill the questionnaire yourself.',
          actionUrl: pageUrl(scope, 'exit-interviews'),
          actorId: actor.userId,
        });
      }
      return { id, workflowId };
    });
  }

  /** HR records the interview, or the leaver fills the questionnaire themselves. */
  async completeExitInterview(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof exitInterviewComplete>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.exitInterviews);
      const row = await one<{ employeeId: string; status: string }>(
        tx,
        `SELECT employee_id AS "employeeId", status FROM peo_exit_interviews WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId],
        'Exit interview',
        id,
      );
      if (!scope.isHr && scope.selfEmployeeId !== row.employeeId) requireHr(scope);
      if (row.status !== 'scheduled') throw new ConflictError('EXIT_INTERVIEW_CLOSED', `This interview is already ${row.status}`);
      await tx.query(
        `UPDATE peo_exit_interviews SET status = 'completed', exit_type = $2, primary_reason = $3, reason_detail = $4, would_rehire = $5,
                would_recommend = $6, ratings = $7, feedback = $8, completed_at = now(), interviewer_id = coalesce(interviewer_id, $9), updated_at = now()
          WHERE id = $1`,
        [
          id,
          input.exitType,
          input.primaryReason,
          input.reasonDetail ?? null,
          input.wouldRehire ?? null,
          input.wouldRecommend ?? null,
          JSON.stringify(input.ratings),
          input.feedback ?? null,
          actor.userId,
        ],
      );
      await peopleEvents.emit(tx, { type: 'exit_interview.completed', workspaceId, employeeId: row.employeeId, actorUserId: actor.userId, interviewId: id });
      return { id, status: 'completed' };
    });
  }

  async declineExitInterview(actor: Actor, workspaceId: string, id: string) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.exitInterviews);
      const row = await one<{ employeeId: string; status: string }>(
        tx,
        `SELECT employee_id AS "employeeId", status FROM peo_exit_interviews WHERE id = $1 AND workspace_id = $2`,
        [id, workspaceId],
        'Exit interview',
        id,
      );
      if (!scope.isHr && scope.selfEmployeeId !== row.employeeId) requireHr(scope);
      if (row.status !== 'scheduled') throw new ConflictError('EXIT_INTERVIEW_CLOSED', `This interview is already ${row.status}`);
      await tx.query(`UPDATE peo_exit_interviews SET status = 'declined', updated_at = now() WHERE id = $1`, [id]);
      return { id, status: 'declined' };
    });
  }

  // --- Full & final settlement -----------------------------------------------------------------------
  async listSettlements(actor: Actor, workspaceId: string, query: z.infer<typeof listQuery>) {
    return this.deps.sql.read(async (tx) => {
      const paging = optionalPage(query);
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.settlements);
      const ids = scope.isHr ? null : scope.selfEmployeeId ? [scope.selfEmployeeId] : [];
      const { rows: items, total } = await pagedQuery(
        tx,
        `SELECT s.id, s.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", s.workflow_id AS "workflowId", s.status,
                to_char(s.last_working_day, 'YYYY-MM-DD') AS "lastWorkingDay", s.currency,
                s.total_earnings::float AS "totalEarnings", s.total_deductions::float AS "totalDeductions", s.net_amount::float AS "netAmount",
                s.created_at AS "createdAt", s.approved_at AS "approvedAt", s.paid_at AS "paidAt"
           FROM peo_settlements s JOIN peo_employees e ON e.id = s.employee_id
          WHERE s.workspace_id = $1 AND ($2::text IS NULL OR s.status = $2) AND ($3::uuid[] IS NULL OR s.employee_id = ANY($3))
          ORDER BY s.created_at DESC LIMIT 300`,
        [workspaceId, query.status ?? null, ids],
        paging,
      );
      return { items, ...pageMeta(paging, total), isHr: scope.isHr };
    });
  }

  async getSettlement(actor: Actor, workspaceId: string, id: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.settlements);
      const settlement = await this.settlement(tx, workspaceId, id);
      if (!scope.isHr && scope.selfEmployeeId !== settlement.employeeId) requireHr(scope);
      const lines = await tx.query(
        `SELECT id, kind, category, label, amount::float AS amount, source, ref_id AS "refId" FROM peo_settlement_lines
          WHERE settlement_id = $1 ORDER BY kind DESC, position`,
        [id],
      );
      return { ...settlement, lines, isHr: scope.isHr };
    });
  }

  /** Drafts a settlement with every amount the system already knows about; HR edits from there. */
  async draftSettlement(actor: Actor, workspaceId: string, input: z.infer<typeof settlementBody>) {
    const id = await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.settlements));
      await employeeRef(tx, workspaceId, input.employeeId);
      const existing = await tx.query(`SELECT 1 FROM peo_settlements WHERE employee_id = $1 AND status NOT IN ('rejected','cancelled')`, [input.employeeId]);
      if (existing.length > 0) throw new ConflictError('SETTLEMENT_EXISTS', 'This person already has a settlement in progress');
      const workflowId = input.workflowId ?? (await this.openOffboarding(tx, input.employeeId));
      const [emp] = await tx.query<{ lastDay: string | null }>(
        `SELECT to_char(coalesce(w.last_working_day, e.leave_date), 'YYYY-MM-DD') AS "lastDay"
           FROM peo_employees e LEFT JOIN peo_workflows w ON w.id = $2 WHERE e.id = $1`,
        [input.employeeId, workflowId],
      );
      const { lines, currency } = await this.computeLines(tx, workspaceId, input.employeeId);
      const settlementId = newId();
      await tx.query(
        `INSERT INTO peo_settlements (id, workspace_id, employee_id, workflow_id, last_working_day, currency, notes, prepared_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [settlementId, workspaceId, input.employeeId, workflowId, emp?.lastDay ?? null, currency, input.notes ?? null, actor.userId],
      );
      await this.writeLines(tx, settlementId, lines);
      await recordAudit(tx, { workspaceId, employeeId: input.employeeId, actorUserId: actor.userId, action: 'settlement.drafted', entity: 'settlement', entityId: settlementId });
      return settlementId;
    });
    return this.getSettlement(actor, workspaceId, id);
  }

  async updateSettlement(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof settlementPatch>) {
    await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.settlements));
      const settlement = await this.settlement(tx, workspaceId, id);
      if (settlement.status !== 'draft' && settlement.status !== 'rejected') {
        throw new ConflictError('SETTLEMENT_LOCKED', `A ${settlement.status} settlement cannot be edited`);
      }
      await tx.query(`DELETE FROM peo_settlement_lines WHERE settlement_id = $1`, [id]);
      await this.writeLines(
        tx,
        id,
        input.lines.map((l) => ({ ...l, source: 'manual', refId: null })),
      );
      await tx.query(`UPDATE peo_settlements SET notes = $2, status = 'draft', updated_at = now() WHERE id = $1`, [id, input.notes ?? null]);
    });
    return this.getSettlement(actor, workspaceId, id);
  }

  async recomputeSettlement(actor: Actor, workspaceId: string, id: string) {
    await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.settlements));
      const settlement = await this.settlement(tx, workspaceId, id);
      if (settlement.status !== 'draft') throw new ConflictError('SETTLEMENT_LOCKED', 'Only drafts can be recalculated');
      const { lines } = await this.computeLines(tx, workspaceId, settlement.employeeId);
      await tx.query(`DELETE FROM peo_settlement_lines WHERE settlement_id = $1 AND source = 'auto'`, [id]);
      const [{ next } = { next: 0 }] = await tx.query<{ next: number }>(`SELECT coalesce(max(position), 0)::int + 1 AS next FROM peo_settlement_lines WHERE settlement_id = $1`, [id]);
      await this.writeLines(tx, id, lines, next);
    });
    return this.getSettlement(actor, workspaceId, id);
  }

  async transitionSettlement(actor: Actor, workspaceId: string, id: string, to: 'submitted' | 'approved' | 'paid' | 'rejected' | 'cancelled', note?: string | null) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.settlements);
      requireHr(scope);
      const settlement = await this.settlement(tx, workspaceId, id);
      const allowed: Record<string, string[]> = {
        submitted: ['draft'],
        approved: ['submitted'],
        rejected: ['submitted'],
        paid: ['approved'],
        cancelled: ['draft', 'submitted', 'rejected'],
      };
      if (!allowed[to]?.includes(settlement.status)) throw new ConflictError('SETTLEMENT_STATE', `Cannot move a ${settlement.status} settlement to ${to}`);
      if (to === 'approved' && settlement.preparedBy === actor.userId && !scope.privileged) {
        throw new ConflictError('SELF_APPROVAL', 'Someone other than the preparer must approve the settlement');
      }
      if (to === 'rejected' && !note) throw new ValidationError({ reason: 'Say why the settlement is sent back' });
      await tx.query(
        `UPDATE peo_settlements SET status = $2,
                submitted_at = CASE WHEN $2 = 'submitted' THEN now() ELSE submitted_at END,
                approved_by = CASE WHEN $2 = 'approved' THEN $3::uuid ELSE approved_by END,
                approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE approved_at END,
                paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE paid_at END,
                review_note = coalesce($4, review_note), updated_at = now()
          WHERE id = $1`,
        [id, to, actor.userId, note ?? null],
      );
      if (to === 'paid') {
        // Paying out the settlement recovers outstanding loan installments.
        await tx.query(
          `UPDATE peo_loan_installments i SET status = 'paid', paid_at = now()
             FROM peo_loans l WHERE l.id = i.loan_id AND l.employee_id = $1 AND l.status = 'active' AND i.status = 'due'`,
          [settlement.employeeId],
        );
        await tx.query(`UPDATE peo_loans SET status = 'closed', closed_at = now(), updated_at = now() WHERE employee_id = $1 AND status = 'active'`, [
          settlement.employeeId,
        ]);
        await peopleEvents.emit(tx, { type: 'settlement.paid', workspaceId, employeeId: settlement.employeeId, actorUserId: actor.userId, settlementId: id });
      }
      await recordAudit(tx, { workspaceId, employeeId: settlement.employeeId, actorUserId: actor.userId, action: `settlement.${to}`, entity: 'settlement', entityId: id, summary: note ?? null });
    });
    return this.getSettlement(actor, workspaceId, id);
  }

  // --- Workflow task links ---------------------------------------------------------------------------
  async linkTemplateTask(actor: Actor, workspaceId: string, templateTaskId: string, input: z.infer<typeof taskLinkBody>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, 'people.onboarding'));
      const task = await one<{ taskType: string }>(
        tx,
        `SELECT tt.task_type AS "taskType" FROM peo_workflow_template_tasks tt JOIN peo_workflow_templates t ON t.id = tt.template_id
          WHERE tt.id = $1 AND t.workspace_id = $2`,
        [templateTaskId, workspaceId],
        'Template task',
        templateTaskId,
      );
      await this.assertLink(tx, workspaceId, task.taskType, input);
      await tx.query(`UPDATE peo_workflow_template_tasks SET link_kind = $2, link_id = $3, updated_at = now() WHERE id = $1`, [
        templateTaskId,
        input.linkKind,
        input.linkId,
      ]);
      return { id: templateTaskId, ...input };
    });
  }

  async linkTask(actor: Actor, workspaceId: string, taskId: string, input: z.infer<typeof taskLinkBody>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, 'people.onboarding'));
      const task = await one<{ taskType: string }>(
        tx,
        `SELECT t.task_type AS "taskType" FROM peo_workflow_tasks t JOIN peo_workflows w ON w.id = t.workflow_id
          WHERE t.id = $1 AND w.workspace_id = $2`,
        [taskId, workspaceId],
        'Task',
        taskId,
      );
      await this.assertLink(tx, workspaceId, task.taskType, input);
      await tx.query(`UPDATE peo_workflow_tasks SET link_kind = $2, link_id = $3, updated_at = now() WHERE id = $1`, [taskId, input.linkKind, input.linkId]);
      return { id: taskId, ...input };
    });
  }

  // --- internals -----------------------------------------------------------------------------------------
  private async pack(tx: SqlExecutor, workspaceId: string, employeeId: string) {
    const [row] = await tx.query<{
      id: string;
      firstDayAt: string | null;
      firstDayLocation: string | null;
      message: string | null;
      contactEmployeeId: string | null;
      contactName: string | null;
      contactEmail: string | null;
      checklist: { label: string; done: boolean }[];
      isPublished: boolean;
      updatedAt: string;
    }>(
      `SELECT p.id, p.first_day_at AS "firstDayAt", p.first_day_location AS "firstDayLocation", p.message,
              p.contact_employee_id AS "contactEmployeeId", ${EMPLOYEE_NAME('c')} AS "contactName", c.email AS "contactEmail",
              p.checklist, p.is_published AS "isPublished", p.updated_at AS "updatedAt"
         FROM peo_welcome_packs p LEFT JOIN peo_employees c ON c.id = p.contact_employee_id
        WHERE p.employee_id = $1 AND p.workspace_id = $2`,
      [employeeId, workspaceId],
    );
    if (!row) return null;
    const [buddy] = await tx.query<{ id: string; name: string; email: string }>(
      `SELECT bd.id, ${EMPLOYEE_NAME('bd')} AS name, bd.email FROM peo_buddy_assignments b JOIN peo_employees bd ON bd.id = b.buddy_employee_id
        WHERE b.employee_id = $1 AND b.status = 'active'`,
      [employeeId],
    );
    return { ...row, buddy: buddy ?? null };
  }

  private async buddy(tx: SqlExecutor, workspaceId: string, id: string) {
    return one<{ employeeId: string; buddyEmployeeId: string; status: string }>(
      tx,
      `SELECT employee_id AS "employeeId", buddy_employee_id AS "buddyEmployeeId", status FROM peo_buddy_assignments WHERE id = $1 AND workspace_id = $2`,
      [id, workspaceId],
      'Buddy assignment',
      id,
    );
  }

  private assertBuddyParty(scope: HrScope, row: { employeeId: string; buddyEmployeeId: string }): void {
    if (scope.isHr || scope.selfEmployeeId === row.buddyEmployeeId || canSee(scope, row.employeeId)) return;
    requireHr(scope, 'Only the pair, their manager and HR see check-ins');
  }

  private async openOffboarding(tx: SqlExecutor, employeeId: string): Promise<string | null> {
    const [row] = await tx.query<{ id: string }>(
      `SELECT id FROM peo_workflows WHERE employee_id = $1 AND kind = 'offboarding' AND deleted_at IS NULL AND status <> 'cancelled'
        ORDER BY created_at DESC LIMIT 1`,
      [employeeId],
    );
    return row?.id ?? null;
  }

  private async exitSummary(tx: SqlExecutor, workspaceId: string) {
    const [summary] = await tx.query<Record<string, unknown>>(
      `SELECT count(*) FILTER (WHERE status = 'completed')::int AS completed,
              count(*) FILTER (WHERE status = 'scheduled')::int AS scheduled,
              count(*) FILTER (WHERE status = 'declined')::int AS declined,
              round(avg(would_recommend) FILTER (WHERE status = 'completed'), 1)::float AS "avgRecommend",
              round(100.0 * count(*) FILTER (WHERE would_rehire) / nullif(count(*) FILTER (WHERE would_rehire IS NOT NULL), 0))::int AS "rehirePct",
              round(100.0 * (count(*) FILTER (WHERE would_recommend >= 9) - count(*) FILTER (WHERE would_recommend <= 6))
                    / nullif(count(*) FILTER (WHERE would_recommend IS NOT NULL), 0))::int AS "exitNps"
         FROM peo_exit_interviews WHERE workspace_id = $1`,
      [workspaceId],
    );
    const reasons = await tx.query(
      `SELECT primary_reason AS reason, count(*)::int AS count FROM peo_exit_interviews
        WHERE workspace_id = $1 AND status = 'completed' GROUP BY primary_reason ORDER BY count DESC`,
      [workspaceId],
    );
    const ratings = await tx.query(
      `SELECT key, round(avg(value::numeric), 2)::float AS average FROM peo_exit_interviews, jsonb_each_text(ratings)
        WHERE workspace_id = $1 AND status = 'completed' GROUP BY key ORDER BY key`,
      [workspaceId],
    );
    return { ...summary, reasons, ratings };
  }

  private async settlement(tx: SqlExecutor, workspaceId: string, id: string) {
    return one<{
      id: string;
      employeeId: string;
      employeeName: string;
      workflowId: string | null;
      status: string;
      lastWorkingDay: string | null;
      currency: string;
      totalEarnings: number;
      totalDeductions: number;
      netAmount: number;
      notes: string | null;
      reviewNote: string | null;
      preparedBy: string;
      approvedAt: string | null;
      paidAt: string | null;
    }>(
      tx,
      `SELECT s.id, s.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", s.workflow_id AS "workflowId", s.status,
              to_char(s.last_working_day, 'YYYY-MM-DD') AS "lastWorkingDay", s.currency, s.total_earnings::float AS "totalEarnings",
              s.total_deductions::float AS "totalDeductions", s.net_amount::float AS "netAmount", s.notes, s.review_note AS "reviewNote",
              s.prepared_by AS "preparedBy", s.approved_at AS "approvedAt", s.paid_at AS "paidAt"
         FROM peo_settlements s JOIN peo_employees e ON e.id = s.employee_id WHERE s.id = $1 AND s.workspace_id = $2`,
      [id, workspaceId],
      'Settlement',
      id,
    );
  }

  private async computeLines(tx: SqlExecutor, workspaceId: string, employeeId: string): Promise<{ lines: SettlementLine[]; currency: string }> {
    const [pay] = await tx.query<{ basePay: number | null; frequency: string | null; currency: string | null; salary: number | null; employeeCurrency: string | null }>(
      `SELECT c.base_pay::float AS "basePay", c.pay_frequency AS frequency, c.currency, e.salary::float AS salary, e.currency AS "employeeCurrency"
         FROM peo_employees e
         LEFT JOIN LATERAL (
           SELECT base_pay, pay_frequency, currency FROM peo_compensation_records
            WHERE employee_id = e.id AND deleted_at IS NULL AND status IN ('active','approved') AND effective_date <= current_date
            ORDER BY effective_date DESC LIMIT 1) c ON true
        WHERE e.id = $1`,
      [employeeId],
    );
    const annual = pay?.basePay != null ? pay.basePay * (ANNUALIZE[pay.frequency ?? 'monthly'] ?? 12) : (pay?.salary ?? 0);
    const dailyRate = annual / WORKING_DAYS_PER_YEAR;
    const currency = pay?.currency ?? pay?.employeeCurrency ?? 'USD';
    const lines: SettlementLine[] = [];

    const leave = await tx.query<{ id: string; name: string; days: number }>(
      `SELECT b.id, lt.name, (b.allocated - b.used - b.pending - b.encashed - b.expired - b.carried_out)::float AS days
         FROM peo_leave_balances b JOIN peo_leave_types lt ON lt.id = b.leave_type_id
        WHERE b.employee_id = $1 AND b.year = extract(year FROM current_date)::int AND lt.encashment_allowed AND lt.is_paid`,
      [employeeId],
    );
    for (const row of leave) {
      if (row.days <= 0 || dailyRate <= 0) continue;
      lines.push({ kind: 'earning', category: 'leave_encashment', label: `${row.name}: ${row.days} day(s) encashed`, amount: money(row.days * dailyRate), source: 'auto', refId: row.id });
    }
    const expenses = await tx.query<{ id: string; amount: number; description: string }>(
      `SELECT id, amount::float AS amount, description FROM peo_expenses WHERE employee_id = $1 AND status = 'approved' AND deleted_at IS NULL`,
      [employeeId],
    );
    for (const row of expenses) {
      lines.push({ kind: 'earning', category: 'expense_reimbursement', label: `Expense: ${row.description}`, amount: money(row.amount), source: 'auto', refId: row.id });
    }
    const loans = await tx.query<{ id: string; kind: string; outstanding: number }>(
      `SELECT l.id, l.kind, coalesce(sum(i.amount) FILTER (WHERE i.status = 'due'), 0)::float AS outstanding
         FROM peo_loans l LEFT JOIN peo_loan_installments i ON i.loan_id = l.id
        WHERE l.employee_id = $1 AND l.status = 'active' GROUP BY l.id`,
      [employeeId],
    );
    for (const row of loans) {
      if (row.outstanding <= 0) continue;
      lines.push({ kind: 'deduction', category: 'loan_recovery', label: `Outstanding ${row.kind}`, amount: money(row.outstanding), source: 'auto', refId: row.id });
    }
    const assets = await tx.query<{ id: string; name: string; value: number | null }>(
      `SELECT id, name, purchase_value::float AS value FROM peo_assets WHERE assigned_to = $1 AND status = 'assigned' AND deleted_at IS NULL`,
      [employeeId],
    );
    for (const row of assets) {
      lines.push({ kind: 'deduction', category: 'asset_recovery', label: `Unreturned asset: ${row.name}`, amount: money(row.value ?? 0), source: 'auto', refId: row.id });
    }
    const travel = await tx.query<{ id: string; destination: string; advance: number }>(
      `SELECT id, destination, advance_requested::float AS advance FROM peo_travel_requests
        WHERE employee_id = $1 AND status = 'approved' AND advance_requested > 0`,
      [employeeId],
    );
    for (const row of travel) {
      lines.push({ kind: 'deduction', category: 'travel_advance', label: `Unsettled travel advance: ${row.destination}`, amount: money(row.advance), source: 'auto', refId: row.id });
    }
    void workspaceId;
    return { lines, currency };
  }

  private async writeLines(tx: SqlExecutor, settlementId: string, lines: SettlementLine[], startAt = 0): Promise<void> {
    let position = startAt;
    for (const line of lines) {
      await tx.query(
        `INSERT INTO peo_settlement_lines (id, settlement_id, kind, category, label, amount, source, ref_id, position) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [newId(), settlementId, line.kind, line.category, line.label, line.amount, line.source, line.refId, position++],
      );
    }
    await tx.query(
      `UPDATE peo_settlements s SET total_earnings = t.earnings, total_deductions = t.deductions, net_amount = t.earnings - t.deductions, updated_at = now()
         FROM (SELECT coalesce(sum(amount) FILTER (WHERE kind = 'earning'), 0) AS earnings,
                      coalesce(sum(amount) FILTER (WHERE kind = 'deduction'), 0) AS deductions
                 FROM peo_settlement_lines WHERE settlement_id = $1) t
        WHERE s.id = $1`,
      [settlementId],
    );
  }

  private async assertLink(tx: SqlExecutor, workspaceId: string, taskType: string, input: z.infer<typeof taskLinkBody>): Promise<void> {
    if ((input.linkKind === null) !== (input.linkId === null)) throw new ValidationError({ linkId: 'Choose both a kind and a record, or clear both' });
    if (input.linkKind === null) return;
    const expected = input.linkKind === 'policy' ? 'policy_acknowledgment' : 'training';
    if (taskType !== expected) throw new ValidationError({ linkKind: `Only ${expected.replace('_', ' ')} tasks can link to a ${input.linkKind}` });
    const table = input.linkKind === 'policy' ? 'peo_policies' : 'peo_learning_courses';
    const ok = await tx.query(`SELECT 1 FROM ${table} WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.linkId, workspaceId]);
    if (ok.length === 0) throw new ValidationError({ linkId: `Unknown ${input.linkKind}` });
  }
}
