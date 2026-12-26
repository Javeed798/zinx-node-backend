import { randomUUID } from 'node:crypto';

import type { ExportQuery } from '../../../dtos/people/extended/common.schema.js';
import type {
  CompensationListQuery,
  CreateBenefitPlanBody,
  CreateCompensationBody,
  CreateEnrollmentBody,
  CreateExpenseBody,
  CreatePayrollLineBody,
  CreatePayrollRunBody,
  EnrollmentListQuery,
  ExpenseListQuery,
  PayrollRunListQuery,
  UpdateBenefitPlanBody,
  UpdateCompensationBody,
  UpdateEnrollmentBody,
  UpdateExpenseBody,
  UpdatePayrollLineBody,
  UpdatePayrollRunBody,
} from '../../../dtos/people/extended/finance.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import {
  BenefitRepository,
  CompensationRepository,
  ExpenseRepository,
  PayrollRepository,
} from '../../../repositories/people/extended/finance.repositories.js';
import { TimeEmployeeRepository } from '../../../repositories/people/time/time-employee.repository.js';
import type { Actor } from '../../../types/actor.js';
import { ExtendedAccess, toCsv, type ListScopeMode } from './extended-access.js';

export const COMPENSATION_SLUG = 'people.compensation';
export const PAYROLL_SLUG = 'people.payroll';
export const BENEFITS_SLUG = 'people.benefits';
export const EXPENSES_SLUG = 'people.expenses';

export class CompensationService {
  private readonly repo = new CompensationRepository();
  private readonly employees = new TimeEmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPENSATION_SLUG);
      const vis = await this.access.visibility(tx, scope, scope.isHr ? 'all' : 'mine');
      const counts = await this.repo.overview(tx, workspaceId, vis.employeeIds);
      return { isHr: scope.isHr, isManager: scope.isManager, employeeId: scope.selfEmployeeId, ...counts };
    });
  }

  async list(actor: Actor, workspaceId: string, query: CompensationListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPENSATION_SLUG);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const found = await this.repo.list(
        tx,
        workspaceId,
        {
          status: query.status,
          q: query.q,
          from: query.from,
          to: query.to,
          employeeId: query.employeeId,
          employeeIds: vis.employeeIds,
          pendingOnly: query.scope === 'approvals',
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPENSATION_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Compensation record', id);
      const employee = await this.employees.find(tx, workspaceId, row.employeeId);
      if (employee === null) throw new NotFoundError('Employee', row.employeeId);
      if (!scope.isHr) this.access.requireHrOrSelf(scope, row.employeeId);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateCompensationBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPENSATION_SLUG);
      this.access.requireUpdate(scope);
      await this.repo.insert(tx, id, workspaceId, actor.userId, body);
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateCompensationBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPENSATION_SLUG);
      this.access.requireUpdate(scope);
      if (!(await this.repo.update(tx, workspaceId, id, body))) throw new NotFoundError('Compensation record', id);
    });
    return this.get(actor, workspaceId, id);
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(actor, workspaceId, id, 'pending', ['draft']);
  }

  async approve(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPENSATION_SLUG);
      this.access.requireUpdate(scope);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Compensation record', id);
      if (row.status !== 'pending') throw new ConflictError('INVALID_STATUS', 'Not pending');
      await this.repo.update(tx, workspaceId, id, {
        status: 'active',
        approvedBy: actor.userId,
        approvedAt: new Date().toISOString(),
      });
    });
    return this.get(actor, workspaceId, id);
  }

  async reject(actor: Actor, workspaceId: string, id: string) {
    return this.setStatus(actor, workspaceId, id, 'rejected', ['pending', 'draft']);
  }

  private async setStatus(actor: Actor, workspaceId: string, id: string, status: string, from: readonly string[]) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPENSATION_SLUG);
      if (status === 'pending') {
        const row = await this.repo.find(tx, workspaceId, id);
        if (row === null) throw new NotFoundError('Compensation record', id);
        if (!scope.isHr && scope.selfEmployeeId !== row.employeeId) {
          throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Cannot submit for another employee');
        }
      } else {
        this.access.requireUpdate(scope);
      }
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Compensation record', id);
      if (!from.includes(row.status)) throw new ConflictError('INVALID_STATUS', `Cannot move from ${row.status}`);
      await this.repo.update(tx, workspaceId, id, { status });
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPENSATION_SLUG);
      this.access.requireUpdate(scope);
      return { byStatus: await this.repo.analytics(tx, workspaceId) };
    });
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPENSATION_SLUG);
      this.access.requireUpdate(scope);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const rows = await this.repo.exportRows(tx, workspaceId, {
        status: query.status,
        q: query.q,
        from: query.from,
        to: query.to,
        employeeId: query.employeeId,
        employeeIds: vis.employeeIds,
      });
      const csv = toCsv(
        ['id', 'employee', 'effectiveDate', 'basePay', 'currency', 'status', 'reason'],
        rows.map((r) => [r.id, r.employeeName, r.effectiveDate, r.basePay, r.currency, r.status, r.changeReason]),
      );
      return { url: null, rows, csv };
    });
  }
}

export class PayrollService {
  private readonly repo = new PayrollRepository();
  private readonly employees = new TimeEmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      const counts = scope.isHr
        ? await this.repo.overview(tx, workspaceId)
        : { total: 0, draft: 0, posted: 0, processing: 0 };
      return { isHr: scope.isHr, isManager: scope.isManager, employeeId: scope.selfEmployeeId, ...counts };
    });
  }

  async listRuns(actor: Actor, workspaceId: string, query: PayrollRunListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      if (!scope.isHr) return pageOf([], 0, page);
      const found = await this.repo.listRuns(
        tx,
        workspaceId,
        { status: query.status, q: query.q, from: query.from, to: query.to },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async getRun(actor: Actor, workspaceId: string, runId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      const run = await this.repo.findRun(tx, workspaceId, runId);
      if (run === null) throw new NotFoundError('Payroll run', runId);
      if (!scope.isHr) {
        const vis = await this.access.visibility(tx, scope, 'mine');
        const lines = await this.repo.listLines(tx, runId, vis.employeeIds);
        return { run: { ...run, totalGross: '—', totalNet: '—' }, lines };
      }
      const lines = await this.repo.listLines(tx, runId, null);
      return { run, lines };
    });
  }

  async createRun(actor: Actor, workspaceId: string, body: CreatePayrollRunBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      await this.repo.insertRun(tx, id, workspaceId, actor.userId, body);
    });
    return this.getRun(actor, workspaceId, id);
  }

  async updateRun(actor: Actor, workspaceId: string, runId: string, body: UpdatePayrollRunBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      if (!(await this.repo.updateRun(tx, workspaceId, runId, body))) throw new NotFoundError('Payroll run', runId);
    });
    return this.getRun(actor, workspaceId, runId);
  }

  async postRun(actor: Actor, workspaceId: string, runId: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      const run = await this.repo.findRun(tx, workspaceId, runId);
      if (run === null) throw new NotFoundError('Payroll run', runId);
      if (run.status === 'posted') throw new ConflictError('ALREADY_POSTED', 'Run already posted');
      await this.repo.recalcRunTotals(tx, runId);
      await this.repo.updateRun(tx, workspaceId, runId, {
        status: 'posted',
        processedAt: new Date().toISOString(),
      });
    });
    return this.getRun(actor, workspaceId, runId);
  }

  async addLine(actor: Actor, workspaceId: string, runId: string, body: CreatePayrollLineBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      if ((await this.repo.findRun(tx, workspaceId, runId)) === null) throw new NotFoundError('Payroll run', runId);
      await this.repo.insertLine(tx, id, runId, body);
      await this.repo.recalcRunTotals(tx, runId);
    });
    return this.getRun(actor, workspaceId, runId);
  }

  async updateLine(actor: Actor, workspaceId: string, lineId: string, body: UpdatePayrollLineBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      const line = await this.repo.findLine(tx, lineId);
      if (line === null) throw new NotFoundError('Payroll line', lineId);
      if (!(await this.repo.updateLine(tx, lineId, body))) throw new NotFoundError('Payroll line', lineId);
      await this.repo.recalcRunTotals(tx, line.runId);
    });
    const line = await this.sql.read(async (tx) => this.repo.findLine(tx, lineId));
    if (line === null) throw new NotFoundError('Payroll line', lineId);
    return this.getRun(actor, workspaceId, line.runId);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      return { byMonth: await this.repo.analytics(tx, workspaceId) };
    });
  }

  async export(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      const runs = await this.repo.listRuns(tx, workspaceId, {}, 500, 0);
      const csv = toCsv(
        ['id', 'label', 'periodStart', 'periodEnd', 'status', 'totalGross', 'totalNet'],
        runs.items.map((r) => [r.id, r.label, r.periodStart, r.periodEnd, r.status, r.totalGross, r.totalNet]),
      );
      return { url: null, rows: runs.items, csv };
    });
  }
}

export class BenefitService {
  private readonly repo = new BenefitRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      const counts = await this.repo.overview(tx, workspaceId);
      return { isHr: scope.isHr, isManager: scope.isManager, employeeId: scope.selfEmployeeId, ...counts };
    });
  }

  async listPlans(actor: Actor, workspaceId: string, query: { q?: string }, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      const found = await this.repo.listPlans(tx, workspaceId, { q: query.q }, page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async getPlan(actor: Actor, workspaceId: string, planId: string) {
    return this.sql.read(async (tx) => {
      await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      const row = await this.repo.findPlan(tx, workspaceId, planId);
      if (row === null) throw new NotFoundError('Benefit plan', planId);
      return row;
    });
  }

  async createPlan(actor: Actor, workspaceId: string, body: CreateBenefitPlanBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      this.access.requireUpdate(scope);
      await this.repo.insertPlan(tx, id, workspaceId, actor.userId, body);
    });
    return this.getPlan(actor, workspaceId, id);
  }

  async updatePlan(actor: Actor, workspaceId: string, planId: string, body: UpdateBenefitPlanBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      this.access.requireUpdate(scope);
      if (!(await this.repo.updatePlan(tx, workspaceId, planId, body))) throw new NotFoundError('Benefit plan', planId);
    });
    return this.getPlan(actor, workspaceId, planId);
  }

  async listEnrollments(actor: Actor, workspaceId: string, query: EnrollmentListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const found = await this.repo.listEnrollments(
        tx,
        workspaceId,
        {
          status: query.status,
          employeeId: query.employeeId,
          employeeIds: vis.employeeIds,
          planId: query.planId,
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async createEnrollment(actor: Actor, workspaceId: string, body: CreateEnrollmentBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      if (!scope.isHr && scope.selfEmployeeId !== body.employeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'You can only enroll yourself');
      }
      if ((await this.repo.findPlan(tx, workspaceId, body.planId)) === null) {
        throw new NotFoundError('Benefit plan', body.planId);
      }
      await this.repo.insertEnrollment(tx, id, workspaceId, body);
    });
    return this.getEnrollment(actor, workspaceId, id);
  }

  async getEnrollment(actor: Actor, workspaceId: string, enrollmentId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      const row = await this.repo.findEnrollment(tx, workspaceId, enrollmentId);
      if (row === null) throw new NotFoundError('Enrollment', enrollmentId);
      if (!scope.isHr) this.access.requireHrOrSelf(scope, row.employeeId);
      return row;
    });
  }

  async updateEnrollment(actor: Actor, workspaceId: string, enrollmentId: string, body: UpdateEnrollmentBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      const existing = await this.repo.findEnrollment(tx, workspaceId, enrollmentId);
      if (existing === null) throw new NotFoundError('Enrollment', enrollmentId);
      const patch: Record<string, unknown> = { ...body };
      if (body.status && body.status !== existing.status) {
        this.access.requireUpdate(scope);
        if (body.status === 'active' && !existing.enrolledAt) {
          patch.enrolledAt = new Date().toISOString();
        }
      } else if (!scope.isHr && scope.selfEmployeeId !== existing.employeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Cannot edit enrollment');
      }
      await this.repo.updateEnrollment(tx, workspaceId, enrollmentId, patch);
    });
    return this.getEnrollment(actor, workspaceId, enrollmentId);
  }

  async approveEnrollment(actor: Actor, workspaceId: string, enrollmentId: string) {
    return this.updateEnrollment(actor, workspaceId, enrollmentId, { status: 'active' });
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      this.access.requireManagerOrHr(scope);
      return { byKind: await this.repo.analytics(tx, workspaceId) };
    });
  }

  async export(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, BENEFITS_SLUG);
      this.access.requireUpdate(scope);
      const plans = await this.repo.listPlans(tx, workspaceId, {}, 500, 0);
      const csv = toCsv(
        ['id', 'name', 'kind', 'provider', 'active', 'enrollments'],
        plans.items.map((p) => [p.id, p.name, p.kind, p.provider, p.isActive, p.enrollmentCount]),
      );
      return { url: null, rows: plans.items, csv };
    });
  }
}

export class ExpenseService {
  private readonly repo = new ExpenseRepository();
  private readonly employees = new TimeEmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EXPENSES_SLUG);
      const vis = await this.access.visibility(tx, scope, 'mine');
      const counts = await this.repo.overview(tx, workspaceId, vis.employeeIds);
      return { isHr: scope.isHr, isManager: scope.isManager, employeeId: scope.selfEmployeeId, ...counts };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ExpenseListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EXPENSES_SLUG);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const found = await this.repo.list(
        tx,
        workspaceId,
        {
          status: query.status,
          category: query.category,
          q: query.q,
          from: query.from,
          to: query.to,
          employeeId: query.employeeId,
          employeeIds: vis.employeeIds,
          pendingOnly: query.scope === 'approvals',
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EXPENSES_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Expense', id);
      const employee = await this.employees.find(tx, workspaceId, row.employeeId);
      if (employee === null) throw new NotFoundError('Employee', row.employeeId);
      this.access.requireView(scope, employee);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateExpenseBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EXPENSES_SLUG);
      const employeeId = body.employeeId ?? scope.selfEmployeeId;
      if (employeeId === null) throw new AuthorizationError('NO_EMPLOYEE_PROFILE', 'Employee required');
      if (body.employeeId && body.employeeId !== scope.selfEmployeeId) this.access.requireUpdate(scope);
      await this.repo.insert(tx, id, workspaceId, { ...body, employeeId });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateExpenseBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EXPENSES_SLUG);
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Expense', id);
      if (!scope.isHr && scope.selfEmployeeId !== existing.employeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Cannot edit expense');
      }
      if (existing.status !== 'draft' && existing.status !== 'rejected') {
        throw new ConflictError('INVALID_STATUS', `A ${existing.status} expense can no longer be edited`);
      }
      await this.repo.update(tx, workspaceId, id, body);
    });
    return this.get(actor, workspaceId, id);
  }

  async submit(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EXPENSES_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Expense', id);
      if (!scope.isHr && scope.selfEmployeeId !== row.employeeId) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Not your expense');
      }
      if (row.status !== 'draft') throw new ConflictError('INVALID_STATUS', 'Only drafts can be submitted');
      await this.repo.update(tx, workspaceId, id, { status: 'submitted', submittedAt: new Date().toISOString() });
    });
    return this.get(actor, workspaceId, id);
  }

  async approve(actor: Actor, workspaceId: string, id: string, note?: string | null) {
    return this.decide(actor, workspaceId, id, 'approved', note);
  }

  async reject(actor: Actor, workspaceId: string, id: string, note?: string | null) {
    return this.decide(actor, workspaceId, id, 'rejected', note);
  }

  private async decide(actor: Actor, workspaceId: string, id: string, status: 'approved' | 'rejected', note?: string | null) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EXPENSES_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Expense', id);
      const employee = await this.employees.find(tx, workspaceId, row.employeeId);
      if (employee === null) throw new NotFoundError('Employee', row.employeeId);
      if (!scope.isHr && !(scope.isManager && employee.managerId === scope.selfEmployeeId)) {
        throw new AuthorizationError('PEOPLE_FORBIDDEN', 'Only HR or manager can decide');
      }
      if (row.employeeId === scope.selfEmployeeId && !actor.isOrgAdmin) {
        throw new AuthorizationError('PEOPLE_SELF_APPROVAL', 'Someone else has to decide on your own expense');
      }
      if (row.status !== 'submitted') throw new ConflictError('INVALID_STATUS', 'Expense is not submitted');
      await this.repo.update(tx, workspaceId, id, {
        status,
        reviewedBy: actor.userId,
        reviewedAt: new Date().toISOString(),
        reviewNote: note ?? null,
      });
    });
    return this.get(actor, workspaceId, id);
  }

  async reimburse(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EXPENSES_SLUG);
      this.access.requireUpdate(scope);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Expense', id);
      if (row.status !== 'approved') throw new ConflictError('INVALID_STATUS', 'Expense must be approved first');
      await this.repo.update(tx, workspaceId, id, { status: 'reimbursed' });
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EXPENSES_SLUG);
      this.access.requireManagerOrHr(scope);
      return { byCategory: await this.repo.analytics(tx, workspaceId) };
    });
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, EXPENSES_SLUG);
      this.access.requireManagerOrHr(scope);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const rows = await this.repo.exportRows(tx, workspaceId, {
        status: query.status,
        q: query.q,
        from: query.from,
        to: query.to,
        employeeId: query.employeeId,
        employeeIds: vis.employeeIds,
      });
      const csv = toCsv(
        ['id', 'employee', 'category', 'amount', 'currency', 'date', 'status'],
        rows.map((r) => [r.id, r.employeeName, r.category, r.amount, r.currency, r.expenseDate, r.status]),
      );
      return { url: null, rows, csv };
    });
  }
}
