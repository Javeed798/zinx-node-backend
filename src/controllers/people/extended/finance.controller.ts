import type { Request, Response } from 'express';

import { exportQuerySchema, financeDecisionSchema } from '../../../dtos/people/extended/common.schema.js';
import {
  benefitPlanListQuerySchema,
  compensationListQuerySchema,
  createBenefitPlanBodySchema,
  createCompensationBodySchema,
  createEnrollmentBodySchema,
  createExpenseBodySchema,
  createPayrollLineBodySchema,
  createPayrollRunBodySchema,
  enrollmentListQuerySchema,
  expenseListQuerySchema,
  payrollProfileBodySchema,
  payrollRunListQuerySchema,
  payrollSettingsBodySchema,
  updateBenefitPlanBodySchema,
  updateCompensationBodySchema,
  updateEnrollmentBodySchema,
  updateExpenseBodySchema,
  updatePayrollLineBodySchema,
  updatePayrollRunBodySchema,
} from '../../../dtos/people/extended/finance.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type {
  BenefitService,
  CompensationService,
  ExpenseService,
  PayrollService,
} from '../../../services/people/extended/finance.service.js';
import { confirmExpenseBody, type CaptureService } from '../../../finance/services/capture.service.js';
import {
  BENEFITS_SLUG,
  COMPENSATION_SLUG,
  EXPENSES_SLUG,
  PAYROLL_SLUG,
} from '../../../services/people/extended/finance.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class CompensationController extends BaseController {
  constructor(private readonly compensation: CompensationService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.compensation.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.compensation.list(
        actorOf(req),
        workspaceParam(req),
        parse(compensationListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.compensation.get(actorOf(req), workspaceParam(req), idParam(req, 'recordId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.compensation.create(actorOf(req), workspaceParam(req), parse(createCompensationBodySchema, req.body)),
    );
  };

  update = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.compensation.update(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'recordId'),
        parse(updateCompensationBodySchema, req.body),
      ),
    );
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.compensation.submit(actorOf(req), workspaceParam(req), idParam(req, 'recordId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    parse(financeDecisionSchema, req.body ?? {});
    this.ok(res, await this.compensation.approve(actorOf(req), workspaceParam(req), idParam(req, 'recordId')));
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    parse(financeDecisionSchema, req.body ?? {});
    this.ok(res, await this.compensation.reject(actorOf(req), workspaceParam(req), idParam(req, 'recordId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.compensation.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.compensation.export(actorOf(req), workspaceParam(req), parse(exportQuerySchema, req.query)),
    );
  };
}

export class PayrollController extends BaseController {
  constructor(private readonly payroll: PayrollService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.payroll.overview(actorOf(req), workspaceParam(req)));
  };

  listRuns = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.payroll.listRuns(
        actorOf(req),
        workspaceParam(req),
        parse(payrollRunListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  getRun = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.payroll.getRun(actorOf(req), workspaceParam(req), idParam(req, 'runId')));
  };

  createRun = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.payroll.createRun(actorOf(req), workspaceParam(req), parse(createPayrollRunBodySchema, req.body)),
    );
  };

  updateRun = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.payroll.updateRun(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'runId'),
        parse(updatePayrollRunBodySchema, req.body),
      ),
    );
  };

  postRun = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.payroll.postRun(actorOf(req), workspaceParam(req), idParam(req, 'runId')));
  };

  generateRun = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.payroll.generateRun(actorOf(req), workspaceParam(req), idParam(req, 'runId')));
  };

  bankFile = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.payroll.bankFile(actorOf(req), workspaceParam(req), idParam(req, 'runId')));
  };

  settings = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.payroll.settings(actorOf(req), workspaceParam(req)));
  };

  saveSettings = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.payroll.saveSettings(actorOf(req), workspaceParam(req), parse(payrollSettingsBodySchema, req.body)));
  };

  listProfiles = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.payroll.listProfiles(actorOf(req), workspaceParam(req)));
  };

  saveProfile = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.payroll.saveProfile(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'employeeId'),
        parse(payrollProfileBodySchema, req.body),
      ),
    );
  };

  addLine = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.payroll.addLine(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'runId'),
        parse(createPayrollLineBodySchema, req.body),
      ),
    );
  };

  updateLine = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.payroll.updateLine(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'lineId'),
        parse(updatePayrollLineBodySchema, req.body),
      ),
    );
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.payroll.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.payroll.export(actorOf(req), workspaceParam(req)));
  };
}

export class BenefitController extends BaseController {
  constructor(private readonly benefits: BenefitService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.benefits.overview(actorOf(req), workspaceParam(req)));
  };

  listPlans = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.benefits.listPlans(
        actorOf(req),
        workspaceParam(req),
        parse(benefitPlanListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  getPlan = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.benefits.getPlan(actorOf(req), workspaceParam(req), idParam(req, 'planId')));
  };

  createPlan = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.benefits.createPlan(actorOf(req), workspaceParam(req), parse(createBenefitPlanBodySchema, req.body)),
    );
  };

  updatePlan = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.benefits.updatePlan(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'planId'),
        parse(updateBenefitPlanBodySchema, req.body),
      ),
    );
  };

  listEnrollments = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.benefits.listEnrollments(
        actorOf(req),
        workspaceParam(req),
        parse(enrollmentListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  createEnrollment = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.benefits.createEnrollment(actorOf(req), workspaceParam(req), parse(createEnrollmentBodySchema, req.body)),
    );
  };

  getEnrollment = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.benefits.getEnrollment(actorOf(req), workspaceParam(req), idParam(req, 'enrollmentId')));
  };

  updateEnrollment = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.benefits.updateEnrollment(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'enrollmentId'),
        parse(updateEnrollmentBodySchema, req.body),
      ),
    );
  };

  approveEnrollment = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.benefits.approveEnrollment(actorOf(req), workspaceParam(req), idParam(req, 'enrollmentId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.benefits.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.benefits.export(actorOf(req), workspaceParam(req)));
  };
}

export class ExpenseController extends BaseController {
  constructor(
    private readonly expenses: ExpenseService,
    private readonly captures: CaptureService,
  ) {
    super();
  }

  listCaptures = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.captures.listExpenseCaptures(actorOf(req), workspaceParam(req)));
  };

  capture = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.captures.captureExpense(actorOf(req), workspaceParam(req), req.file));
  };

  confirmCapture = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.captures.confirmExpense(actorOf(req), workspaceParam(req), idParam(req, 'captureId'), parse(confirmExpenseBody, req.body ?? {})),
    );
  };

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.expenses.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.expenses.list(
        actorOf(req),
        workspaceParam(req),
        parse(expenseListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.expenses.get(actorOf(req), workspaceParam(req), idParam(req, 'expenseId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.expenses.create(actorOf(req), workspaceParam(req), parse(createExpenseBodySchema, req.body)),
    );
  };

  update = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.expenses.update(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'expenseId'),
        parse(updateExpenseBodySchema, req.body),
      ),
    );
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.expenses.submit(actorOf(req), workspaceParam(req), idParam(req, 'expenseId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    const body = parse(financeDecisionSchema, req.body ?? {});
    this.ok(res, await this.expenses.approve(actorOf(req), workspaceParam(req), idParam(req, 'expenseId'), body.note));
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    const body = parse(financeDecisionSchema, req.body ?? {});
    this.ok(res, await this.expenses.reject(actorOf(req), workspaceParam(req), idParam(req, 'expenseId'), body.note));
  };

  reimburse = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.expenses.reimburse(actorOf(req), workspaceParam(req), idParam(req, 'expenseId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.expenses.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.expenses.export(actorOf(req), workspaceParam(req), parse(exportQuerySchema, req.query)));
  };
}

// Slugs referenced by routes (re-export for convenience)
export { BENEFITS_SLUG, COMPENSATION_SLUG, EXPENSES_SLUG, PAYROLL_SLUG };
