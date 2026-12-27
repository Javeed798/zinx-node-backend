import type { z } from 'zod';

import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { optionalPage, pageMeta } from '../http/page.js';
import { pagedQuery, statsOver } from '../platform/sql/paged.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { Actor } from '../types/actor.js';
import {
  EMPLOYEE_NAME,
  HR_SLUGS,
  employeeRef,
  hrScope,
  money,
  newId,
  one,
  pageUrl,
  recordAudit,
  requireHr,
  requireSelf,
  visibleIds,
  type HrDeps,
  type HrScope,
} from './kit.js';
import type { collectBody, gradeMapBody, listQuery, loanApproveBody, loanBody, payGradeBody, travelBody, travelCompleteBody } from './schemas.js';

const ANNUALIZE: Record<string, number> = { weekly: 52, biweekly: 26, monthly: 12, annual: 1 };

export type Installment = { seq: number; dueMonth: string; principal: number; interest: number; amount: number };

/** Equal monthly installments (reducing balance); the last one absorbs rounding. */
export function amortize(principal: number, annualRatePct: number, months: number, startMonth: string): Installment[] {
  const r = annualRatePct / 12 / 100;
  const emi = r === 0 ? principal / months : (principal * r * (1 + r) ** months) / ((1 + r) ** months - 1);
  const [year, month] = startMonth.split('-').map(Number) as [number, number];
  const out: Installment[] = [];
  let balance = principal;
  for (let i = 0; i < months; i++) {
    const interest = money(balance * r);
    let principalPart = money(emi - interest);
    if (i === months - 1) principalPart = money(balance);
    balance = money(balance - principalPart);
    const due = new Date(Date.UTC(year, month - 1 + i, 1));
    out.push({ seq: i + 1, dueMonth: due.toISOString().slice(0, 10), principal: principalPart, interest, amount: money(principalPart + interest) });
  }
  return out;
}

/** Pay: loans & salary advances, pay grades with compa-ratio, travel requests (→ expenses) and payslips. */
export class PayHrService {
  constructor(private readonly deps: HrDeps) {}

  // --- Loans & advances --------------------------------------------------------------------------
  async listLoans(actor: Actor, workspaceId: string, query: z.infer<typeof listQuery>) {
    return this.deps.sql.read(async (tx) => {
      const paging = optionalPage(query);
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.loans);
      const employeeId = scope.isHr ? (query.employeeId ?? null) : (scope.selfEmployeeId ?? '00000000-0000-0000-0000-000000000000');
      const text = `SELECT l.id, l.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", l.kind, l.principal::float AS principal, l.currency,
                l.interest_rate_pct::float AS "interestRatePct", l.installments, to_char(l.start_month, 'YYYY-MM') AS "startMonth", l.purpose,
                l.status, l.review_note AS "reviewNote", l.created_at AS "createdAt",
                coalesce((SELECT sum(i.amount) FROM peo_loan_installments i WHERE i.loan_id = l.id AND i.status = 'due'), 0)::float AS outstanding,
                (SELECT count(*)::int FROM peo_loan_installments i WHERE i.loan_id = l.id AND i.status = 'paid') AS "paidCount",
                (SELECT to_char(min(i.due_month), 'YYYY-MM') FROM peo_loan_installments i WHERE i.loan_id = l.id AND i.status = 'due') AS "nextDue"
           FROM peo_loans l JOIN peo_employees e ON e.id = l.employee_id
          WHERE l.workspace_id = $1 AND ($2::uuid IS NULL OR l.employee_id = $2) AND ($3::text IS NULL OR l.status = $3)
          ORDER BY (l.status = 'pending') DESC, l.created_at DESC LIMIT 300`;
      const params = [workspaceId, employeeId, query.status ?? null];
      const { rows: items, total } = await pagedQuery(tx, text, params, paging);
      const stats = await statsOver(tx, text, [workspaceId, employeeId, null], `count(*) FILTER (WHERE status = 'pending')::int AS waiting, count(*) FILTER (WHERE status = 'active')::int AS active,
                count(*) FILTER (WHERE status = 'closed')::int AS closed, coalesce(sum(outstanding), 0)::float AS outstanding,
                (array_agg(currency ORDER BY "createdAt" DESC))[1] AS currency`);
      return { items, ...pageMeta(paging, total), stats, isHr: scope.isHr };
    });
  }

  async getLoan(actor: Actor, workspaceId: string, id: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.loans);
      const loan = await this.loan(tx, workspaceId, id);
      if (!scope.isHr && loan.employeeId !== scope.selfEmployeeId) requireHr(scope);
      const schedule = await tx.query(
        `SELECT seq, to_char(due_month, 'YYYY-MM') AS "dueMonth", principal::float AS principal, interest::float AS interest, amount::float AS amount,
                status, paid_at AS "paidAt" FROM peo_loan_installments WHERE loan_id = $1 ORDER BY seq`,
        [id],
      );
      const preview = loan.status === 'pending' ? amortize(loan.principal, 0, loan.installments, loan.startMonth) : null;
      return { ...loan, schedule, preview, isHr: scope.isHr };
    });
  }

  async requestLoan(actor: Actor, workspaceId: string, input: z.infer<typeof loanBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.loans);
      const employeeId = requireSelf(scope);
      const open = await tx.query(`SELECT 1 FROM peo_loans WHERE employee_id = $1 AND kind = $2 AND status = 'pending'`, [employeeId, input.kind]);
      if (open.length > 0) throw new ConflictError('LOAN_PENDING', `You already have a ${input.kind} request waiting for HR`);
      const id = newId();
      await tx.query(
        `INSERT INTO peo_loans (id, workspace_id, employee_id, kind, principal, currency, installments, start_month, purpose)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, workspaceId, employeeId, input.kind, input.principal, input.currency, input.installments, `${input.startMonth}-01`, input.purpose],
      );
      await this.deps.notifier.notifyMany(tx, await this.deps.notifier.hrRecipients(tx, workspaceId, HR_SLUGS.loans), {
        workspaceId,
        kind: 'loan.requested',
        title: `${input.kind === 'loan' ? 'Loan' : 'Salary advance'} request`,
        body: `${input.currency} ${input.principal} over ${input.installments} month(s)`,
        actionUrl: pageUrl(scope, 'loans'),
        actorId: actor.userId,
      });
      return { id, status: 'pending' };
    });
  }

  async approveLoan(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof loanApproveBody>) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.loans);
      requireHr(scope);
      const loan = await this.pendingLoan(tx, workspaceId, id, scope);
      const rate = loan.kind === 'advance' ? 0 : input.interestRatePct;
      for (const i of amortize(loan.principal, rate, loan.installments, loan.startMonth)) {
        await tx.query(
          `INSERT INTO peo_loan_installments (id, loan_id, seq, due_month, principal, interest, amount) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [newId(), id, i.seq, i.dueMonth, i.principal, i.interest, i.amount],
        );
      }
      await tx.query(
        `UPDATE peo_loans SET status = 'active', interest_rate_pct = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4, updated_at = now() WHERE id = $1`,
        [id, rate, actor.userId, input.note ?? null],
      );
      await this.notifyBorrower(tx, scope, loan.employeeId, 'Loan approved', `Repayment starts ${loan.startMonth}.`, actor.userId);
      await recordAudit(tx, { workspaceId, employeeId: loan.employeeId, actorUserId: actor.userId, action: 'loan.approved', entity: 'loan', entityId: id, summary: `${loan.currency} ${loan.principal}` });
    });
    return this.getLoan(actor, workspaceId, id);
  }

  async rejectLoan(actor: Actor, workspaceId: string, id: string, reason: string) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.loans);
      requireHr(scope);
      const loan = await this.pendingLoan(tx, workspaceId, id, scope);
      await tx.query(`UPDATE peo_loans SET status = 'rejected', reviewed_by = $2, reviewed_at = now(), review_note = $3, updated_at = now() WHERE id = $1`, [
        id,
        actor.userId,
        reason,
      ]);
      await this.notifyBorrower(tx, scope, loan.employeeId, 'Loan request declined', reason, actor.userId);
    });
    return this.getLoan(actor, workspaceId, id);
  }

  async cancelLoan(actor: Actor, workspaceId: string, id: string) {
    await this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.loans);
      const loan = await this.loan(tx, workspaceId, id);
      if (loan.employeeId !== scope.selfEmployeeId) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only the requester can withdraw this request');
      if (loan.status !== 'pending') throw new ConflictError('LOAN_STATE', `A ${loan.status} loan cannot be withdrawn`);
      await tx.query(`UPDATE peo_loans SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
    });
    return this.getLoan(actor, workspaceId, id);
  }

  /** Payroll recovery: marks every installment due in the month as paid and closes fully repaid loans. */
  async collect(actor: Actor, workspaceId: string, input: z.infer<typeof collectBody>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.loans));
      if (input.payrollRunId) {
        await one(tx, `SELECT id FROM peo_payroll_runs WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`, [input.payrollRunId, workspaceId], 'Payroll run', input.payrollRunId);
      }
      const paid = await tx.query<{ amount: number }>(
        `UPDATE peo_loan_installments i SET status = 'paid', paid_at = now(), payroll_run_id = $3
           FROM peo_loans l
          WHERE l.id = i.loan_id AND l.workspace_id = $1 AND l.status = 'active' AND i.status = 'due' AND i.due_month <= $2::date
          RETURNING i.amount::float AS amount`,
        [workspaceId, `${input.month}-01`, input.payrollRunId ?? null],
      );
      const closed = await tx.query(
        `UPDATE peo_loans l SET status = 'closed', closed_at = now(), updated_at = now()
          WHERE l.workspace_id = $1 AND l.status = 'active'
            AND NOT EXISTS (SELECT 1 FROM peo_loan_installments i WHERE i.loan_id = l.id AND i.status = 'due')
          RETURNING l.id`,
        [workspaceId],
      );
      return { month: input.month, installments: paid.length, total: money(paid.reduce((s, r) => s + r.amount, 0)), loansClosed: closed.length };
    });
  }

  // --- Pay grades ----------------------------------------------------------------------------------
  async listGrades(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.payGrades);
      const items = await tx.query(
        `SELECT g.id, g.code, g.name, g.currency, g.min_pay::float AS "minPay", g.mid_pay::float AS "midPay", g.max_pay::float AS "maxPay", g.notes,
                coalesce(json_agg(json_build_object('designationId', dg.designation_id, 'designation', d.name)) FILTER (WHERE dg.designation_id IS NOT NULL), '[]') AS designations
           FROM peo_pay_grades g
           LEFT JOIN peo_designation_grades dg ON dg.pay_grade_id = g.id
           LEFT JOIN cfg_options d ON d.id = dg.designation_id
          WHERE g.workspace_id = $1 GROUP BY g.id ORDER BY g.min_pay, g.code`,
        [workspaceId],
      );
      return { items, isHr: scope.isHr };
    });
  }

  async saveGrade(actor: Actor, workspaceId: string, id: string | null, input: z.infer<typeof payGradeBody>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.payGrades));
      const clash = await tx.query(`SELECT 1 FROM peo_pay_grades WHERE workspace_id = $1 AND code = $2 AND id IS DISTINCT FROM $3::uuid`, [workspaceId, input.code, id]);
      if (clash.length > 0) throw new ConflictError('GRADE_CODE_TAKEN', 'Another grade uses that code');
      if (id === null) {
        const gradeId = newId();
        await tx.query(
          `INSERT INTO peo_pay_grades (id, workspace_id, code, name, currency, min_pay, mid_pay, max_pay, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [gradeId, workspaceId, input.code, input.name, input.currency, input.minPay, input.midPay, input.maxPay, input.notes ?? null, actor.userId],
        );
        return { id: gradeId };
      }
      await one(tx, `SELECT id FROM peo_pay_grades WHERE id = $1 AND workspace_id = $2`, [id, workspaceId], 'Pay grade', id);
      await tx.query(
        `UPDATE peo_pay_grades SET code = $2, name = $3, currency = $4, min_pay = $5, mid_pay = $6, max_pay = $7, notes = $8, updated_at = now() WHERE id = $1`,
        [id, input.code, input.name, input.currency, input.minPay, input.midPay, input.maxPay, input.notes ?? null],
      );
      return { id };
    });
  }

  async deleteGrade(actor: Actor, workspaceId: string, id: string) {
    await this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.payGrades));
      await tx.query(`DELETE FROM peo_pay_grades WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
    });
  }

  async mapDesignation(actor: Actor, workspaceId: string, input: z.infer<typeof gradeMapBody>) {
    return this.deps.sql.run(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.payGrades));
      if (input.payGradeId === null) {
        await tx.query(`DELETE FROM peo_designation_grades WHERE workspace_id = $1 AND designation_id = $2`, [workspaceId, input.designationId]);
        return { ok: true };
      }
      await one(tx, `SELECT id FROM peo_pay_grades WHERE id = $1 AND workspace_id = $2`, [input.payGradeId, workspaceId], 'Pay grade', input.payGradeId);
      await tx.query(
        `INSERT INTO peo_designation_grades (workspace_id, designation_id, pay_grade_id) VALUES ($1,$2,$3)
         ON CONFLICT (workspace_id, designation_id) DO UPDATE SET pay_grade_id = EXCLUDED.pay_grade_id`,
        [workspaceId, input.designationId, input.payGradeId],
      );
      return { ok: true };
    });
  }

  /** Annualised current pay vs the grade of each person's designation. */
  async compaRatio(actor: Actor, workspaceId: string) {
    return this.deps.sql.read(async (tx) => {
      requireHr(await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.payGrades), 'Pay positioning is limited to HR');
      const rows = await tx.query<{
        employeeId: string;
        employeeName: string;
        designation: string | null;
        grade: string | null;
        currency: string | null;
        minPay: number | null;
        midPay: number | null;
        maxPay: number | null;
        basePay: number | null;
        frequency: string | null;
        payCurrency: string | null;
      }>(
        `SELECT e.id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", d.name AS designation, g.code AS grade, g.currency,
                g.min_pay::float AS "minPay", g.mid_pay::float AS "midPay", g.max_pay::float AS "maxPay",
                c.base_pay::float AS "basePay", c.pay_frequency AS frequency, c.currency AS "payCurrency"
           FROM peo_employees e
           LEFT JOIN cfg_options d ON d.id = e.designation_id
           LEFT JOIN peo_designation_grades dg ON dg.workspace_id = e.workspace_id AND dg.designation_id = e.designation_id
           LEFT JOIN peo_pay_grades g ON g.id = dg.pay_grade_id
           LEFT JOIN LATERAL (
             SELECT base_pay, pay_frequency, currency FROM peo_compensation_records
              WHERE employee_id = e.id AND deleted_at IS NULL AND status IN ('active','approved') AND effective_date <= current_date
              ORDER BY effective_date DESC LIMIT 1) c ON true
          WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status IN ('active','on_leave')
          ORDER BY "employeeName"`,
        [workspaceId],
      );
      const items = rows.map((r) => {
        const annual = r.basePay === null ? null : money(r.basePay * (ANNUALIZE[r.frequency ?? 'monthly'] ?? 12));
        const comparable = annual !== null && r.midPay !== null && (r.currency === null || r.payCurrency === null || r.currency === r.payCurrency);
        const compa = comparable ? Math.round((100 * annual!) / r.midPay!) / 100 : null;
        const position =
          !comparable || r.minPay === null || r.maxPay === null
            ? r.grade === null
              ? 'no_grade'
              : annual === null
                ? 'no_pay'
                : 'currency_mismatch'
            : annual! < r.minPay
              ? 'below_range'
              : annual! > r.maxPay
                ? 'above_range'
                : 'in_range';
        return { ...r, annualPay: annual, compaRatio: compa, position };
      });
      const graded = items.filter((i) => i.compaRatio !== null);
      return {
        items,
        summary: {
          people: items.length,
          graded: graded.length,
          belowRange: items.filter((i) => i.position === 'below_range').length,
          aboveRange: items.filter((i) => i.position === 'above_range').length,
          avgCompa: graded.length ? Math.round((100 * graded.reduce((s, i) => s + i.compaRatio!, 0)) / graded.length) / 100 : null,
        },
      };
    });
  }

  // --- Travel ---------------------------------------------------------------------------------------
  async listTravel(actor: Actor, workspaceId: string, query: z.infer<typeof listQuery>) {
    return this.deps.sql.read(async (tx) => {
      const paging = optionalPage(query);
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.travel);
      const ids = visibleIds(scope);
      const text = `SELECT t.id, t.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", t.purpose, t.origin, t.destination,
                to_char(t.depart_on, 'YYYY-MM-DD') AS "departOn", to_char(t.return_on, 'YYYY-MM-DD') AS "returnOn", t.travel_mode AS "travelMode",
                t.estimated_cost::float AS "estimatedCost", t.advance_requested::float AS "advanceRequested", t.currency, t.status,
                t.review_note AS "reviewNote", t.expense_id AS "expenseId", t.created_at AS "createdAt",
                (t.employee_id = $4) AS "isMine", (e.manager_id = $4) AS "isReport"
           FROM peo_travel_requests t JOIN peo_employees e ON e.id = t.employee_id
          WHERE t.workspace_id = $1 AND ($2::text IS NULL OR t.status = $2) AND ($3::uuid[] IS NULL OR t.employee_id = ANY($3))
          ORDER BY (t.status = 'pending') DESC, t.depart_on DESC LIMIT 300`;
      const params = [workspaceId, query.status ?? null, ids, scope.selfEmployeeId];
      const { rows: items, total } = await pagedQuery(tx, text, params, paging);
      const stats = await statsOver(tx, text, [workspaceId, null, ids, scope.selfEmployeeId], `count(*) FILTER (WHERE status = 'pending')::int AS pending,
                count(*) FILTER (WHERE status = 'approved' AND "departOn" >= to_char(current_date, 'YYYY-MM-DD'))::int AS upcoming,
                count(*) FILTER (WHERE status = 'approved' AND "returnOn" < to_char(current_date, 'YYYY-MM-DD'))::int AS "toClose",
                count(*) FILTER (WHERE status = 'completed')::int AS completed`);
      return { items, ...pageMeta(paging, total), stats, isHr: scope.isHr };
    });
  }

  async requestTravel(actor: Actor, workspaceId: string, input: z.infer<typeof travelBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.travel);
      const employeeId = requireSelf(scope);
      if (input.advanceRequested > input.estimatedCost && input.estimatedCost > 0) {
        throw new ValidationError({ advanceRequested: 'The advance cannot exceed the estimated cost' });
      }
      const id = newId();
      await tx.query(
        `INSERT INTO peo_travel_requests (id, workspace_id, employee_id, purpose, origin, destination, depart_on, return_on, travel_mode,
                                          estimated_cost, advance_requested, currency)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [id, workspaceId, employeeId, input.purpose, input.origin, input.destination, input.departOn, input.returnOn, input.travelMode, input.estimatedCost, input.advanceRequested, input.currency],
      );
      const employee = await employeeRef(tx, workspaceId, employeeId);
      const approvers = employee.managerId
        ? [(await employeeRef(tx, workspaceId, employee.managerId)).userId].filter((u): u is string => !!u)
        : await this.deps.notifier.hrRecipients(tx, workspaceId, HR_SLUGS.travel);
      await this.deps.notifier.notifyMany(tx, approvers, {
        workspaceId,
        kind: 'travel.requested',
        title: 'Travel request',
        body: `${employee.name}: ${input.origin} → ${input.destination}, ${input.departOn}`,
        actionUrl: pageUrl(scope, 'approvals'),
        actorId: actor.userId,
      });
      return { id, status: 'pending' };
    });
  }

  async decideTravel(actor: Actor, workspaceId: string, id: string, approve: boolean, note: string | null | undefined) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.travel);
      const trip = await this.trip(tx, workspaceId, id);
      if (trip.employeeId === scope.selfEmployeeId) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You cannot approve your own trip');
      if (!scope.isHr && !scope.reportIds.includes(trip.employeeId)) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only the manager or HR can decide');
      if (trip.status !== 'pending') throw new ConflictError('TRAVEL_STATE', `This request is already ${trip.status}`);
      if (!approve && !note) throw new ValidationError({ reason: 'Say why the trip is declined' });
      await tx.query(
        `UPDATE peo_travel_requests SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4, updated_at = now() WHERE id = $1`,
        [id, approve ? 'approved' : 'rejected', actor.userId, note ?? null],
      );
      const employee = await employeeRef(tx, workspaceId, trip.employeeId);
      if (employee.userId) {
        await this.deps.notifier.notify(tx, {
          userId: employee.userId,
          workspaceId,
          kind: `travel.${approve ? 'approved' : 'rejected'}`,
          title: approve ? 'Trip approved' : 'Trip declined',
          body: note ?? `${trip.destination}, ${trip.departOn}`,
          actionUrl: pageUrl(scope, 'travel'),
          actorId: actor.userId,
        });
      }
      return { id, status: approve ? 'approved' : 'rejected' };
    });
  }

  async cancelTravel(actor: Actor, workspaceId: string, id: string) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.travel);
      const trip = await this.trip(tx, workspaceId, id);
      if (trip.employeeId !== scope.selfEmployeeId && !scope.isHr) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only the traveller or HR can cancel');
      if (!['pending', 'approved'].includes(trip.status)) throw new ConflictError('TRAVEL_STATE', `A ${trip.status} trip cannot be cancelled`);
      await tx.query(`UPDATE peo_travel_requests SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      return { id, status: 'cancelled' };
    });
  }

  /** After the trip: files the expense claim (submitted for approval) and settles the advance. */
  async completeTravel(actor: Actor, workspaceId: string, id: string, input: z.infer<typeof travelCompleteBody>) {
    return this.deps.sql.run(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.travel);
      const trip = await this.trip(tx, workspaceId, id);
      if (trip.employeeId !== scope.selfEmployeeId && !scope.isHr) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only the traveller or HR can close the trip');
      if (trip.status !== 'approved') throw new ConflictError('TRAVEL_STATE', 'Only approved trips can be completed');
      let expenseId: string | null = null;
      if (input.actualCost > 0) {
        expenseId = newId();
        await tx.query(
          `INSERT INTO peo_expenses (id, workspace_id, employee_id, category, amount, currency, expense_date, description, receipt_ref, status, submitted_at)
           VALUES ($1,$2,$3,'travel',$4,$5,$6,$7,$8,'submitted',now())`,
          [
            expenseId,
            workspaceId,
            trip.employeeId,
            input.actualCost,
            trip.currency,
            trip.returnOn,
            input.description ?? `Trip to ${trip.destination} (${trip.departOn} – ${trip.returnOn})`,
            `travel:${id}`,
          ],
        );
      }
      await tx.query(`UPDATE peo_travel_requests SET status = 'completed', expense_id = $2, updated_at = now() WHERE id = $1`, [id, expenseId]);
      return {
        id,
        status: 'completed',
        expenseId,
        advance: trip.advanceRequested,
        balance: money(input.actualCost - trip.advanceRequested),
      };
    });
  }

  // --- Payslips --------------------------------------------------------------------------------------
  async payslips(actor: Actor, workspaceId: string, employeeId: string | 'me') {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.payslips);
      const id = employeeId === 'me' ? requireSelf(scope) : employeeId;
      if (!scope.isHr && id !== scope.selfEmployeeId) requireHr(scope, 'Payslips are visible to HR and the employee');
      const items = await tx.query(
        `SELECT l.id, r.id AS "runId", r.label, to_char(r.period_start, 'YYYY-MM-DD') AS "periodStart", to_char(r.period_end, 'YYYY-MM-DD') AS "periodEnd",
                r.status, l.gross_pay::float AS "grossPay", l.deductions::float AS deductions, l.net_pay::float AS "netPay"
           FROM peo_payroll_lines l JOIN peo_payroll_runs r ON r.id = l.run_id AND r.deleted_at IS NULL
          WHERE l.employee_id = $1 AND r.workspace_id = $2 AND ($3::boolean OR r.status = 'posted')
          ORDER BY r.period_end DESC LIMIT 60`,
        [id, workspaceId, scope.isHr],
      );
      return { employeeId: id, items };
    });
  }

  async payslip(actor: Actor, workspaceId: string, lineId: string) {
    return this.deps.sql.read(async (tx) => {
      const scope = await hrScope(this.deps, tx, actor, workspaceId, HR_SLUGS.payslips);
      const line = await one<{
        id: string;
        employeeId: string;
        runId: string;
        label: string;
        periodStart: string;
        periodEnd: string;
        status: string;
        grossPay: number;
        deductions: number;
        netPay: number;
        components: Record<string, unknown>;
      }>(
        tx,
        `SELECT l.id, l.employee_id AS "employeeId", r.id AS "runId", r.label, to_char(r.period_start, 'YYYY-MM-DD') AS "periodStart",
                to_char(r.period_end, 'YYYY-MM-DD') AS "periodEnd", r.status, l.gross_pay::float AS "grossPay", l.deductions::float AS deductions,
                l.net_pay::float AS "netPay", l.components
           FROM peo_payroll_lines l JOIN peo_payroll_runs r ON r.id = l.run_id
          WHERE l.id = $1 AND r.workspace_id = $2 AND r.deleted_at IS NULL`,
        [lineId, workspaceId],
        'Payslip',
        lineId,
      );
      if (!scope.isHr && line.employeeId !== scope.selfEmployeeId) requireHr(scope, 'Payslips are visible to HR and the employee');
      if (!scope.isHr && line.status !== 'posted') throw new AuthorizationError('PEOPLE_FORBIDDEN', 'This payslip is not released yet');
      const [person] = await tx.query(
        `SELECT ${EMPLOYEE_NAME('e')} AS name, e.employee_code AS code, e.job_title AS "jobTitle", d.name AS department, e.email,
                to_char(e.join_date, 'YYYY-MM-DD') AS "joinDate", o.name AS organization, w.name AS workspace
           FROM peo_employees e JOIN core_workspaces w ON w.id = e.workspace_id JOIN core_organizations o ON o.id = w.organization_id
           LEFT JOIN cfg_options d ON d.id = e.department_id WHERE e.id = $1`,
        [line.employeeId],
      );
      const loanDeductions = await tx.query(
        `SELECT l.kind, i.seq, l.installments, i.amount::float AS amount
           FROM peo_loan_installments i JOIN peo_loans l ON l.id = i.loan_id
          WHERE l.employee_id = $1 AND i.payroll_run_id = $2 ORDER BY i.seq`,
        [line.employeeId, line.runId],
      );
      const { earnings, deductions } = splitComponents(line.components);
      const deductionLines = loanDeductions.length ? deductions.filter((row) => !/^loan$/i.test(row.label)) : deductions;
      return { ...line, employee: person, earnings, deductionLines, loanDeductions };
    });
  }

  // --- internals ----------------------------------------------------------------------------------------
  private async loan(tx: SqlExecutor, workspaceId: string, id: string) {
    return one<{
      id: string;
      employeeId: string;
      employeeName: string;
      kind: string;
      principal: number;
      currency: string;
      interestRatePct: number;
      installments: number;
      startMonth: string;
      purpose: string;
      status: string;
      reviewNote: string | null;
    }>(
      tx,
      `SELECT l.id, l.employee_id AS "employeeId", ${EMPLOYEE_NAME('e')} AS "employeeName", l.kind, l.principal::float AS principal, l.currency,
              l.interest_rate_pct::float AS "interestRatePct", l.installments, to_char(l.start_month, 'YYYY-MM') AS "startMonth", l.purpose, l.status,
              l.review_note AS "reviewNote"
         FROM peo_loans l JOIN peo_employees e ON e.id = l.employee_id WHERE l.id = $1 AND l.workspace_id = $2`,
      [id, workspaceId],
      'Loan',
      id,
    );
  }

  private async pendingLoan(tx: SqlExecutor, workspaceId: string, id: string, scope: HrScope) {
    const loan = await this.loan(tx, workspaceId, id);
    if (loan.status !== 'pending') throw new ConflictError('LOAN_STATE', `This request is already ${loan.status}`);
    if (loan.employeeId === scope.selfEmployeeId) throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Someone else in HR must decide your own request');
    return loan;
  }

  private async trip(tx: SqlExecutor, workspaceId: string, id: string) {
    return one<{ employeeId: string; status: string; destination: string; departOn: string; returnOn: string; currency: string; advanceRequested: number }>(
      tx,
      `SELECT employee_id AS "employeeId", status, destination, to_char(depart_on, 'YYYY-MM-DD') AS "departOn", to_char(return_on, 'YYYY-MM-DD') AS "returnOn",
              currency, advance_requested::float AS "advanceRequested"
         FROM peo_travel_requests WHERE id = $1 AND workspace_id = $2`,
      [id, workspaceId],
      'Travel request',
      id,
    );
  }

  private async notifyBorrower(tx: SqlExecutor, scope: HrScope, employeeId: string, title: string, body: string, actorId: string) {
    const employee = await employeeRef(tx, scope.workspaceId, employeeId);
    if (!employee.userId) return;
    await this.deps.notifier.notify(tx, { userId: employee.userId, workspaceId: scope.workspaceId, kind: 'loan.reviewed', title, body, actionUrl: pageUrl(scope, 'loans'), actorId });
  }
}

/** Payroll components are free-form; numbers with "deduction"-like keys go right, the rest left. */
function splitComponents(components: Record<string, unknown>) {
  const earnings: { label: string; amount: number }[] = [];
  const deductions: { label: string; amount: number }[] = [];
  const DEDUCTION = /(tax|deduct|pf|provident|insurance|loan|advance|esi|social|withhold|pension|benefit|fica|tds|paye|national)/i;
  for (const [key, value] of Object.entries(components ?? {})) {
    const amount = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    if (!Number.isFinite(amount)) continue;
    const label = key.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    (DEDUCTION.test(key) ? deductions : earnings).push({ label, amount: Math.abs(amount) });
  }
  return { earnings, deductions };
}
