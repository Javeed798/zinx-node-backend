import { Router } from 'express';

import type {
  BenefitController,
  CompensationController,
  ExpenseController,
  PayrollController,
} from '../../controllers/people/extended/finance.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import {
  BENEFITS_SLUG,
  COMPENSATION_SLUG,
  EXPENSES_SLUG,
  PAYROLL_SLUG,
} from '../../services/people/extended/finance.service.js';
import { createUploadMiddleware } from '../../files/upload-middleware.js';

/** Compensation, payroll, benefits and expenses. */
export class FinanceRoutes {
  readonly router: Router;

  constructor(
    compensation: CompensationController,
    payroll: PayrollController,
    benefits: BenefitController,
    expenses: ExpenseController,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router({ mergeParams: true });
    const r = this.router;

    const compRead = permit.require(COMPENSATION_SLUG, AccessLevel.READ).handler;
    const compHr = permit.require(COMPENSATION_SLUG, AccessLevel.UPDATE).handler;
    r.get('/compensation/overview', compRead, compensation.overview);
    r.get('/compensation/analytics', compRead, compensation.analytics);
    r.get('/compensation/export', compRead, compensation.export);
    r.get('/compensation', compRead, compensation.list);
    r.post('/compensation', compHr, compensation.create);
    r.get('/compensation/:recordId', compRead, compensation.get);
    r.patch('/compensation/:recordId', compHr, compensation.update);
    r.post('/compensation/:recordId/submit', compRead, compensation.submit);
    r.post('/compensation/:recordId/approve', compHr, compensation.approve);
    r.post('/compensation/:recordId/reject', compHr, compensation.reject);

    const payRead = permit.require(PAYROLL_SLUG, AccessLevel.READ).handler;
    const payHr = permit.require(PAYROLL_SLUG, AccessLevel.UPDATE).handler;
    r.get('/payroll/overview', payRead, payroll.overview);
    r.get('/payroll/analytics', payRead, payroll.analytics);
    r.get('/payroll/export', payRead, payroll.export);
    r.get('/payroll/settings', payHr, payroll.settings);
    r.patch('/payroll/settings', payHr, payroll.saveSettings);
    r.get('/payroll/profiles', payHr, payroll.listProfiles);
    r.patch('/payroll/profiles/:employeeId', payHr, payroll.saveProfile);
    r.get('/payroll/runs', payRead, payroll.listRuns);
    r.post('/payroll/runs', payHr, payroll.createRun);
    r.get('/payroll/runs/:runId', payRead, payroll.getRun);
    r.patch('/payroll/runs/:runId', payHr, payroll.updateRun);
    r.post('/payroll/runs/:runId/generate', payHr, payroll.generateRun);
    r.post('/payroll/runs/:runId/post', payHr, payroll.postRun);
    r.get('/payroll/runs/:runId/bank-file', payHr, payroll.bankFile);
    r.post('/payroll/runs/:runId/lines', payHr, payroll.addLine);
    r.patch('/payroll/lines/:lineId', payHr, payroll.updateLine);

    const benRead = permit.require(BENEFITS_SLUG, AccessLevel.READ).handler;
    const benHr = permit.require(BENEFITS_SLUG, AccessLevel.UPDATE).handler;
    r.get('/benefits/overview', benRead, benefits.overview);
    r.get('/benefits/analytics', benRead, benefits.analytics);
    r.get('/benefits/export', benRead, benefits.export);
    r.get('/benefits/plans', benRead, benefits.listPlans);
    r.post('/benefits/plans', benHr, benefits.createPlan);
    r.get('/benefits/plans/:planId', benRead, benefits.getPlan);
    r.patch('/benefits/plans/:planId', benHr, benefits.updatePlan);
    r.get('/benefits/enrollments', benRead, benefits.listEnrollments);
    r.post('/benefits/enrollments', benRead, benefits.createEnrollment);
    r.get('/benefits/enrollments/:enrollmentId', benRead, benefits.getEnrollment);
    r.patch('/benefits/enrollments/:enrollmentId', benRead, benefits.updateEnrollment);
    r.post('/benefits/enrollments/:enrollmentId/approve', benHr, benefits.approveEnrollment);

    const expRead = permit.require(EXPENSES_SLUG, AccessLevel.READ).handler;
    const expHr = permit.require(EXPENSES_SLUG, AccessLevel.UPDATE).handler;
    const receiptUpload = createUploadMiddleware({
      maxBytes: 8 * 1024 * 1024,
      allowedMimes: new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'text/plain']),
    });
    r.get('/expenses/overview', expRead, expenses.overview);
    r.get('/expenses/analytics', expRead, expenses.analytics);
    r.get('/expenses/export', expRead, expenses.export);
    r.get('/expenses/captures', expRead, expenses.listCaptures);
    r.post('/expenses/captures', expRead, receiptUpload, expenses.capture);
    r.post('/expenses/captures/:captureId/confirm', expRead, expenses.confirmCapture);
    r.get('/expenses', expRead, expenses.list);
    r.post('/expenses', expRead, expenses.create);
    r.get('/expenses/:expenseId', expRead, expenses.get);
    r.patch('/expenses/:expenseId', expRead, expenses.update);
    r.post('/expenses/:expenseId/submit', expRead, expenses.submit);
    r.post('/expenses/:expenseId/approve', expRead, expenses.approve);
    r.post('/expenses/:expenseId/reject', expRead, expenses.reject);
    r.post('/expenses/:expenseId/reimburse', expHr, expenses.reimburse);
  }
}
