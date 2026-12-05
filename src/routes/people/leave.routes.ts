import { Router } from 'express';

import type { LeaveBalanceController } from '../../controllers/people/leave-balance.controller.js';
import type { LeaveBenefitController } from '../../controllers/people/leave-benefit.controller.js';
import type { LeaveConfigController } from '../../controllers/people/leave-config.controller.js';
import type { LeaveReportController } from '../../controllers/people/leave-report.controller.js';
import type { LeaveRequestController } from '../../controllers/people/leave-request.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';

/**
 * Mounted under `/workspaces/:workspaceId/people` (see `PeopleRoutes`) at `/leave`.
 *
 * Gates: `read` is every member (self-service; the services add the self /
 * manager / HR checks), `hr` is UPDATE on `people.leave` (policy, accrual and
 * adjustment administration). Static paths are registered before `:id` ones.
 */
export class LeaveRoutes {
  readonly router: Router;

  constructor(
    config: LeaveConfigController,
    requests: LeaveRequestController,
    balances: LeaveBalanceController,
    benefits: LeaveBenefitController,
    reports: LeaveReportController,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router({ mergeParams: true });
    const slug = 'people.leave';
    const read = permit.require(slug, AccessLevel.READ).handler;
    const hr = permit.require(slug, AccessLevel.UPDATE).handler;
    const r = this.router;
    const base = '/leave';

    r.get(`${base}/overview`, read, config.overview);
    r.get(`${base}/settings`, read, config.settings);
    r.put(`${base}/settings`, hr, config.updateSettings);

    r.get(`${base}/types`, read, config.listTypes);
    r.post(`${base}/types/seed`, hr, config.seedTypes);
    r.post(`${base}/types`, hr, config.createType);
    r.get(`${base}/types/:typeId`, read, config.getType);
    r.patch(`${base}/types/:typeId`, hr, config.updateType);
    r.delete(`${base}/types/:typeId`, hr, config.removeType);

    r.get(`${base}/policies`, read, config.listPolicies);
    r.post(`${base}/policies`, hr, config.createPolicy);
    r.get(`${base}/policies/:policyId`, read, config.getPolicy);
    r.patch(`${base}/policies/:policyId`, hr, config.updatePolicy);
    r.delete(`${base}/policies/:policyId`, hr, config.removePolicy);

    r.get(`${base}/requests/preview`, read, requests.preview);
    r.get(`${base}/requests/pending`, read, requests.pending);
    r.get(`${base}/requests`, read, requests.list);
    r.post(`${base}/requests`, read, requests.create);
    r.get(`${base}/requests/:requestId`, read, requests.get);
    r.post(`${base}/requests/:requestId/approve`, read, requests.approve);
    r.post(`${base}/requests/:requestId/reject`, read, requests.reject);
    r.post(`${base}/requests/:requestId/cancel`, read, requests.cancel);

    r.get(`${base}/balances/me`, read, balances.mine);
    r.get(`${base}/balances/employee/:employeeId`, read, balances.forEmployee);
    r.post(`${base}/balances/adjust`, hr, balances.adjust);
    r.get(`${base}/balances`, read, balances.list);
    r.get(`${base}/ledger`, read, balances.ledger);

    r.get(`${base}/accruals/runs`, hr, balances.accrualRuns);
    r.post(`${base}/accruals/run`, hr, balances.runAccruals);
    r.get(`${base}/accruals`, read, balances.listAccruals);
    r.post(`${base}/accruals`, hr, balances.grantAccrual);

    r.get(`${base}/carryforwards`, read, balances.listCarryforwards);
    r.post(`${base}/carryforwards/run`, hr, balances.runCarryforwards);
    r.post(`${base}/carryforwards`, read, balances.requestCarryforward);
    r.post(`${base}/carryforwards/:carryforwardId/approve`, read, balances.approveCarryforward);
    r.post(`${base}/carryforwards/:carryforwardId/reject`, read, balances.rejectCarryforward);
    r.post(`${base}/carryforwards/:carryforwardId/cancel`, read, balances.cancelCarryforward);

    r.get(`${base}/encashments`, read, benefits.listEncashments);
    r.post(`${base}/encashments`, read, benefits.requestEncashment);
    r.post(`${base}/encashments/:encashmentId/approve`, hr, benefits.approveEncashment);
    r.post(`${base}/encashments/:encashmentId/reject`, hr, benefits.rejectEncashment);
    r.post(`${base}/encashments/:encashmentId/pay`, hr, benefits.payEncashment);
    r.post(`${base}/encashments/:encashmentId/cancel`, read, benefits.cancelEncashment);

    r.get(`${base}/comp-off`, read, benefits.listCompOffs);
    r.post(`${base}/comp-off`, read, benefits.requestCompOff);
    r.post(`${base}/comp-off/:compOffId/approve`, read, benefits.approveCompOff);
    r.post(`${base}/comp-off/:compOffId/reject`, read, benefits.rejectCompOff);
    r.post(`${base}/comp-off/:compOffId/cancel`, read, benefits.cancelCompOff);

    r.get(`${base}/expiry-reminders`, read, benefits.listReminders);
    r.post(`${base}/expiry-reminders/run`, hr, benefits.runReminders);
    r.post(`${base}/expiry-reminders`, hr, benefits.createReminder);

    r.get(`${base}/analytics`, read, reports.analytics);
    r.get(`${base}/export`, read, reports.export);
    r.get(`${base}/calendar`, read, reports.calendar);
  }
}
