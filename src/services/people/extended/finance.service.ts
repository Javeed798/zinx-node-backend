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
  PayrollProfileBody,
  PayrollRunListQuery,
  PayrollSettingsBody,
  UpdateBenefitPlanBody,
  UpdateCompensationBody,
  UpdateEnrollmentBody,
  UpdateExpenseBody,
  UpdatePayrollLineBody,
  UpdatePayrollRunBody,
} from '../../../dtos/people/extended/finance.schema.js';
import { AuthorizationError } from '../../../errors/authorization-error.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { DomainError } from '../../../errors/domain-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { SqlExecutor } from '../../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import {
  bankFileCsv,
  computeStatutory,
  DEFAULT_PAYROLL_PROFILE,
  DEFAULT_PAYROLL_SETTINGS,
  monthlyPay,
  type PayrollCountry,
  type PayrollProfile,
  type PayrollSettings,
} from '../../../people-hr/statutory.js';
import { postPayrollJournal } from '../../../people-hr/payroll-books.js';
import { money } from '../../../supply/common.js';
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
      if (body.generate) await generatePayrollLines(tx, this.repo, workspaceId, id, body.periodEnd);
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

  async generateRun(actor: Actor, workspaceId: string, runId: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      const run = await this.repo.findRun(tx, workspaceId, runId);
      if (run === null) throw new NotFoundError('Payroll run', runId);
      if (run.status === 'posted') throw new ConflictError('ALREADY_POSTED', 'Posted runs cannot be regenerated');
      await generatePayrollLines(tx, this.repo, workspaceId, runId, run.periodEnd);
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
      const lines = await this.repo.listLines(tx, runId, null);
      if (lines.length === 0) throw new ConflictError('PAYROLL_EMPTY', 'Add or generate payroll lines before posting');
      await collectRunLoans(tx, workspaceId, runId, run.periodEnd);
      await this.repo.recalcRunTotals(tx, runId);
      const books = summarizePayrollLines(lines);
      const journal = await postPayrollJournal(tx, {
        workspaceId,
        runId,
        label: run.label,
        periodEnd: run.periodEnd,
        userId: actor.userId,
        ...books,
      });
      await this.repo.updateRun(tx, workspaceId, runId, {
        status: 'posted',
        processedAt: new Date().toISOString(),
        journalId: journal?.id ?? null,
        journalNumber: journal?.number ?? null,
      });
    });
    return this.getRun(actor, workspaceId, runId);
  }

  async bankFile(actor: Actor, workspaceId: string, runId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      const run = await this.repo.findRun(tx, workspaceId, runId);
      if (run === null) throw new NotFoundError('Payroll run', runId);
      if (run.status !== 'posted') throw new ConflictError('PAYROLL_NOT_POSTED', 'Bank files are available after the run is posted');
      const settings = await loadPayrollSettings(tx, workspaceId);
      const rows = await tx.query<{
        employeeName: string;
        employeeCode: string | null;
        netPay: number;
        bankAccount: string | null;
        bankIfsc: string | null;
        bankName: string | null;
      }>(
        `SELECT trim(e.first_name || ' ' || e.last_name) AS "employeeName", e.employee_code AS "employeeCode",
                l.net_pay::float AS "netPay", p.bank_account AS "bankAccount", p.bank_ifsc AS "bankIfsc", p.bank_name AS "bankName"
           FROM peo_payroll_lines l
           JOIN peo_employees e ON e.id = l.employee_id
           LEFT JOIN peo_payroll_profiles p ON p.employee_id = e.id
          WHERE l.run_id = $1
          ORDER BY e.last_name, e.first_name`,
        [runId],
      );
      const csv = bankFileCsv(
        rows.map((row) => ({
          employeeName: row.employeeName,
          employeeCode: row.employeeCode,
          account: row.bankAccount,
          ifsc: row.bankIfsc,
          bankName: row.bankName,
          amount: Number(row.netPay),
          narration: `${run.label} payroll`,
        })),
        settings.country,
      );
      await this.repo.updateRun(tx, workspaceId, runId, { bankFileAt: new Date().toISOString() });
      const missingBank = rows.filter((row) => !row.bankAccount || (settings.country === 'IN' && !row.bankIfsc)).length;
      return {
        filename: `${settings.country === 'IN' ? 'neft' : 'ach'}-${run.periodEnd}.csv`,
        csv,
        rows: rows.length,
        missingBank,
        journalNumber: run.journalNumber,
      };
    });
  }

  async settings(actor: Actor, workspaceId: string) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      return loadPayrollSettings(tx, workspaceId);
    });
  }

  async saveSettings(actor: Actor, workspaceId: string, body: PayrollSettingsBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      const current = await loadPayrollSettings(tx, workspaceId);
      const next = { ...current, ...body };
      await tx.query(
        `INSERT INTO peo_payroll_settings
           (workspace_id, country, pf_enabled, esi_enabled, pt_enabled, tds_enabled, pf_wage_ceiling, esi_wage_ceiling, basic_percent, pt_state, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
         ON CONFLICT (workspace_id) DO UPDATE SET
           country = EXCLUDED.country, pf_enabled = EXCLUDED.pf_enabled, esi_enabled = EXCLUDED.esi_enabled,
           pt_enabled = EXCLUDED.pt_enabled, tds_enabled = EXCLUDED.tds_enabled, pf_wage_ceiling = EXCLUDED.pf_wage_ceiling,
           esi_wage_ceiling = EXCLUDED.esi_wage_ceiling, basic_percent = EXCLUDED.basic_percent, pt_state = EXCLUDED.pt_state,
           updated_at = now()`,
        [
          workspaceId,
          next.country,
          next.pfEnabled,
          next.esiEnabled,
          next.ptEnabled,
          next.tdsEnabled,
          next.pfWageCeiling,
          next.esiWageCeiling,
          next.basicPercent,
          next.ptState,
        ],
      );
      return next;
    });
  }

  async listProfiles(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      const items = await tx.query(
        `SELECT e.id AS "employeeId", trim(e.first_name || ' ' || e.last_name) AS "employeeName", e.employee_code AS "employeeCode",
                p.pan, p.uan, p.esi_number AS "esiNumber", coalesce(p.pf_applicable, true) AS "pfApplicable",
                coalesce(p.esi_applicable, true) AS "esiApplicable", p.pt_state AS "ptState", coalesce(p.tax_regime, 'new') AS "taxRegime",
                p.bank_account AS "bankAccount", p.bank_ifsc AS "bankIfsc", p.bank_name AS "bankName"
           FROM peo_employees e
           LEFT JOIN peo_payroll_profiles p ON p.employee_id = e.id
          WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status = 'active'
          ORDER BY e.last_name, e.first_name`,
        [workspaceId],
      );
      return { items };
    });
  }

  async saveProfile(actor: Actor, workspaceId: string, employeeId: string, body: PayrollProfileBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      const [employee] = await tx.query<{ id: string }>(
        `SELECT id FROM peo_employees WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [employeeId, workspaceId],
      );
      if (!employee) throw new NotFoundError('Employee', employeeId);
      const current = await loadPayrollProfile(tx, employeeId);
      const next = { ...current, ...body };
      await tx.query(
        `INSERT INTO peo_payroll_profiles
           (employee_id, workspace_id, pan, uan, esi_number, pf_applicable, esi_applicable, pt_state, tax_regime, bank_account, bank_ifsc, bank_name, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now())
         ON CONFLICT (employee_id) DO UPDATE SET
           pan = EXCLUDED.pan, uan = EXCLUDED.uan, esi_number = EXCLUDED.esi_number, pf_applicable = EXCLUDED.pf_applicable,
           esi_applicable = EXCLUDED.esi_applicable, pt_state = EXCLUDED.pt_state, tax_regime = EXCLUDED.tax_regime,
           bank_account = EXCLUDED.bank_account, bank_ifsc = EXCLUDED.bank_ifsc, bank_name = EXCLUDED.bank_name, updated_at = now()`,
        [
          employeeId,
          workspaceId,
          next.pan ?? null,
          next.uan ?? null,
          next.esiNumber ?? null,
          next.pfApplicable,
          next.esiApplicable,
          next.ptState ?? null,
          next.taxRegime,
          next.bankAccount ?? null,
          next.bankIfsc ?? null,
          next.bankName ?? null,
        ],
      );
      return { employeeId, ...next };
    });
  }

  async addLine(actor: Actor, workspaceId: string, runId: string, body: CreatePayrollLineBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, PAYROLL_SLUG);
      this.access.requireUpdate(scope);
      const run = await this.repo.findRun(tx, workspaceId, runId);
      if (run === null) throw new NotFoundError('Payroll run', runId);
      if (run.status === 'posted') throw new ConflictError('ALREADY_POSTED', 'Posted runs cannot be edited');
      const line = await pricedPayrollLine(tx, workspaceId, run.periodEnd, body);
      await this.repo.insertLine(tx, id, runId, line);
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
      const run = await this.repo.findRun(tx, workspaceId, line.runId);
      if (run === null) throw new NotFoundError('Payroll run', line.runId);
      if (run.status === 'posted') throw new ConflictError('ALREADY_POSTED', 'Posted runs cannot be edited');
      const priced = await pricedPayrollLine(tx, workspaceId, run.periodEnd, {
        employeeId: line.employeeId,
        grossPay: body.grossPay ?? Number(line.grossPay),
        deductions: body.deductions,
        netPay: body.netPay,
        components: body.components,
        calculate: body.calculate ?? body.deductions === undefined,
      });
      if (!(await this.repo.updateLine(tx, lineId, priced))) throw new NotFoundError('Payroll line', lineId);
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
        ['id', 'label', 'periodStart', 'periodEnd', 'status', 'totalGross', 'totalNet', 'journalNumber'],
        runs.items.map((r) => [r.id, r.label, r.periodStart, r.periodEnd, r.status, r.totalGross, r.totalNet, r.journalNumber]),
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
        ['id', 'name', 'kind', 'provider', 'active', 'employeePremium', 'employerPremium', 'enrollments'],
        plans.items.map((p) => [p.id, p.name, p.kind, p.provider, p.isActive, p.employeePremium, p.employerPremium, p.enrollmentCount]),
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
      await this.assertExpensePolicy(tx, workspaceId, row);
      await this.repo.update(tx, workspaceId, id, { status: 'submitted', submittedAt: new Date().toISOString() });
    });
    return this.get(actor, workspaceId, id);
  }

  private async assertExpensePolicy(
    tx: SqlExecutor,
    workspaceId: string,
    row: { amount: string; category: string; receiptRef: string | null; employeeId: string },
  ) {
    const policies = await tx.query<{ requireReceipt: boolean; receiptRequiredAbove: number; maxClaim: number | null; categoryLimits: Record<string, number> }>(
      `SELECT require_receipt AS "requireReceipt", receipt_required_above::float AS "receiptRequiredAbove",
              max_claim::float AS "maxClaim", category_limits AS "categoryLimits"
         FROM fin_expense_policies WHERE workspace_id = $1`,
      [workspaceId],
    );
    const policy = policies[0];
    if (!policy) return;
    const amount = Number(row.amount);
    if (policy.maxClaim !== null && amount > policy.maxClaim) {
      throw new DomainError('EXPENSE_POLICY_MAX', `Claims cannot exceed ${policy.maxClaim}`);
    }
    const needsReceipt = policy.requireReceipt || (policy.receiptRequiredAbove > 0 && amount >= policy.receiptRequiredAbove);
    if (needsReceipt && !row.receiptRef) {
      throw new DomainError('EXPENSE_RECEIPT_REQUIRED', 'Attach a receipt before submitting this claim');
    }
    const limit = policy.categoryLimits?.[row.category];
    if (limit !== undefined) {
      const [spent] = await tx.query<{ total: number }>(
        `SELECT coalesce(sum(amount),0)::float AS total FROM peo_expenses
          WHERE workspace_id = $1 AND employee_id = $2 AND category = $3 AND deleted_at IS NULL
            AND status IN ('submitted','approved','reimbursed')
            AND expense_date >= date_trunc('month', CURRENT_DATE)`,
        [workspaceId, row.employeeId, row.category],
      );
      if ((spent?.total ?? 0) + amount > limit) {
        throw new DomainError('EXPENSE_POLICY_CATEGORY', `${row.category} is limited to ${limit} this month`);
      }
    }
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

type ProfileRow = PayrollProfile & {
  pan: string | null;
  uan: string | null;
  esiNumber: string | null;
  bankAccount: string | null;
  bankIfsc: string | null;
  bankName: string | null;
};

async function loadPayrollSettings(tx: SqlExecutor, workspaceId: string): Promise<PayrollSettings> {
  const rows = await tx.query<{
    country: PayrollCountry;
    pfEnabled: boolean;
    esiEnabled: boolean;
    ptEnabled: boolean;
    tdsEnabled: boolean;
    pfWageCeiling: number;
    esiWageCeiling: number;
    basicPercent: number;
    ptState: string;
  }>(
    `SELECT country, pf_enabled AS "pfEnabled", esi_enabled AS "esiEnabled", pt_enabled AS "ptEnabled", tds_enabled AS "tdsEnabled",
            pf_wage_ceiling::float AS "pfWageCeiling", esi_wage_ceiling::float AS "esiWageCeiling",
            basic_percent::float AS "basicPercent", pt_state AS "ptState"
       FROM peo_payroll_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  if (rows[0]) return rows[0];
  await tx.query(`INSERT INTO peo_payroll_settings (workspace_id) VALUES ($1) ON CONFLICT DO NOTHING`, [workspaceId]);
  return { ...DEFAULT_PAYROLL_SETTINGS };
}

async function loadPayrollProfile(tx: SqlExecutor, employeeId: string): Promise<ProfileRow> {
  const rows = await tx.query<ProfileRow>(
    `SELECT pan, uan, esi_number AS "esiNumber", pf_applicable AS "pfApplicable", esi_applicable AS "esiApplicable",
            pt_state AS "ptState", tax_regime AS "taxRegime", bank_account AS "bankAccount", bank_ifsc AS "bankIfsc", bank_name AS "bankName"
       FROM peo_payroll_profiles WHERE employee_id = $1`,
    [employeeId],
  );
  return (
    rows[0] ?? {
      ...DEFAULT_PAYROLL_PROFILE,
      pan: null,
      uan: null,
      esiNumber: null,
      bankAccount: null,
      bankIfsc: null,
      bankName: null,
    }
  );
}

async function pricedPayrollLine(
  tx: SqlExecutor,
  workspaceId: string,
  periodEnd: string,
  body: CreatePayrollLineBody | (UpdatePayrollLineBody & { employeeId: string; grossPay: number }),
) {
  const calculate = body.calculate ?? body.deductions === undefined;
  if (!calculate) {
    const gross = Number(body.grossPay ?? 0);
    const deductions = Number(body.deductions ?? 0);
    return {
      employeeId: body.employeeId,
      grossPay: gross,
      deductions,
      netPay: body.netPay ?? money(gross - deductions),
      components: body.components ?? {},
    };
  }
  const computed = await computeEmployeePay(tx, workspaceId, body.employeeId, Number(body.grossPay), periodEnd);
  return {
    employeeId: body.employeeId,
    grossPay: computed.gross,
    deductions: computed.deductions,
    netPay: computed.net,
    components: computed.components,
  };
}

async function computeEmployeePay(tx: SqlExecutor, workspaceId: string, employeeId: string, gross: number, periodEnd: string) {
  const settings = await loadPayrollSettings(tx, workspaceId);
  const profile = await loadPayrollProfile(tx, employeeId);
  const benefits = await tx.query<{ name: string; employeePremium: number; employerPremium: number; coverageLevel: string }>(
    `SELECT p.name, p.employee_premium::float AS "employeePremium", p.employer_premium::float AS "employerPremium", e.coverage_level AS "coverageLevel"
       FROM peo_benefit_enrollments e
       JOIN peo_benefit_plans p ON p.id = e.plan_id AND p.deleted_at IS NULL AND p.is_active
      WHERE e.workspace_id = $1 AND e.employee_id = $2 AND e.status = 'active' AND e.deleted_at IS NULL`,
    [workspaceId, employeeId],
  );
  const [loan] = await tx.query<{ amount: number }>(
    `SELECT coalesce(sum(i.amount), 0)::float AS amount
       FROM peo_loan_installments i
       JOIN peo_loans l ON l.id = i.loan_id
      WHERE l.workspace_id = $1 AND l.employee_id = $2 AND l.status = 'active' AND i.status = 'due' AND i.due_month <= $3::date`,
    [workspaceId, employeeId, periodEnd],
  );
  return computeStatutory({
    gross,
    settings,
    profile,
    benefits,
    loanRecovery: Number(loan?.amount ?? 0),
  });
}

async function generatePayrollLines(
  tx: SqlExecutor,
  repo: PayrollRepository,
  workspaceId: string,
  runId: string,
  periodEnd: string,
) {
  const employees = await tx.query<{ employeeId: string; basePay: number | null; frequency: string | null; salary: number | null }>(
    `SELECT e.id AS "employeeId", c.base_pay::float AS "basePay", c.pay_frequency AS frequency, e.salary::float AS salary
       FROM peo_employees e
       LEFT JOIN LATERAL (
         SELECT base_pay, pay_frequency
           FROM peo_compensation_records
          WHERE employee_id = e.id AND workspace_id = e.workspace_id AND deleted_at IS NULL
            AND status = 'active' AND effective_date <= $2::date
          ORDER BY effective_date DESC
          LIMIT 1
       ) c ON true
      WHERE e.workspace_id = $1 AND e.deleted_at IS NULL AND e.status IN ('active', 'on_leave')
        AND NOT EXISTS (SELECT 1 FROM peo_payroll_lines l WHERE l.run_id = $3 AND l.employee_id = e.id)`,
    [workspaceId, periodEnd, runId],
  );
  for (const employee of employees) {
    const monthly =
      employee.basePay != null
        ? monthlyPay(employee.basePay, employee.frequency ?? 'monthly')
        : employee.salary != null
          ? employee.salary >= 100000
            ? money(employee.salary / 12)
            : money(employee.salary)
          : 0;
    if (monthly <= 0) continue;
    const computed = await computeEmployeePay(tx, workspaceId, employee.employeeId, monthly, periodEnd);
    await repo.insertLine(tx, randomUUID(), runId, {
      employeeId: employee.employeeId,
      grossPay: computed.gross,
      deductions: computed.deductions,
      netPay: computed.net,
      components: computed.components,
    });
  }
  await repo.recalcRunTotals(tx, runId);
}

async function collectRunLoans(tx: SqlExecutor, workspaceId: string, runId: string, periodEnd: string) {
  await tx.query(
    `UPDATE peo_loan_installments i SET status = 'paid', paid_at = now(), payroll_run_id = $2
       FROM peo_loans l
       JOIN peo_payroll_lines pl ON pl.employee_id = l.employee_id AND pl.run_id = $2
      WHERE l.id = i.loan_id AND l.workspace_id = $1 AND l.status = 'active' AND i.status = 'due' AND i.due_month <= $3::date
        AND coalesce((pl.components->>'loan')::numeric, 0) > 0`,
    [workspaceId, runId, periodEnd],
  );
  await tx.query(
    `UPDATE peo_loans l SET status = 'closed', closed_at = now(), updated_at = now()
      WHERE l.workspace_id = $1 AND l.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM peo_loan_installments i WHERE i.loan_id = l.id AND i.status = 'due')`,
    [workspaceId],
  );
}

function summarizePayrollLines(
  lines: readonly { grossPay: string; netPay: string; deductions: string; components: Record<string, unknown> }[],
) {
  let gross = 0;
  let net = 0;
  let loanRecovery = 0;
  let statutoryEmployee = 0;
  let statutoryEmployer = 0;
  let benefitsEmployee = 0;
  let benefitsEmployer = 0;
  let otherDeductions = 0;
  for (const line of lines) {
    const components = line.components ?? {};
    const employer = (components.employer ?? {}) as Record<string, unknown>;
    const pf = num(components.pf);
    const esi = num(components.esi);
    const pt = num(components.professional_tax);
    const tds = num(components.tds) + num(components.paye) + num(components.federal_tax);
    const fica = num(components.fica);
    const ni = num(components.national_insurance);
    const benefits = num(components.benefits);
    const loan = num(components.loan);
    const other = num(components.other_deduction);
    gross = money(gross + Number(line.grossPay));
    net = money(net + Number(line.netPay));
    loanRecovery = money(loanRecovery + loan);
    statutoryEmployee = money(statutoryEmployee + pf + esi + pt + tds + fica + ni);
    statutoryEmployer = money(statutoryEmployer + num(employer.pf) + num(employer.esi) + num(employer.fica));
    benefitsEmployee = money(benefitsEmployee + benefits);
    benefitsEmployer = money(benefitsEmployer + num(employer.benefits));
    const classified = money(pf + esi + pt + tds + fica + ni + benefits + loan + other);
    const unclassified = money(Math.max(0, Number(line.deductions) - classified));
    otherDeductions = money(otherDeductions + other + unclassified);
  }
  return { gross, net, loanRecovery, statutoryEmployee, statutoryEmployer, benefitsEmployee, benefitsEmployer, otherDeductions };
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : 0;
  return Number.isFinite(n) ? n : 0;
}
