import type { Router } from 'express';

import { LeaveBalanceController } from '../controllers/people/leave-balance.controller.js';
import { LeaveBenefitController } from '../controllers/people/leave-benefit.controller.js';
import { LeaveConfigController } from '../controllers/people/leave-config.controller.js';
import { LeaveReportController } from '../controllers/people/leave-report.controller.js';
import { LeaveRequestController } from '../controllers/people/leave-request.controller.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { LeaveRoutes } from '../routes/people/leave.routes.js';
import { LeaveAccrualService } from '../services/people/leave-accrual.service.js';
import { LeaveBalanceService } from '../services/people/leave-balance.service.js';
import { LeaveCarryforwardService } from '../services/people/leave-carryforward.service.js';
import { LeaveCompOffService } from '../services/people/leave-compoff.service.js';
import { LeaveAccess } from '../services/people/leave-common.js';
import { LeaveConfigService } from '../services/people/leave-config.service.js';
import { LeaveEncashmentService } from '../services/people/leave-encashment.service.js';
import { LeaveExpiryService } from '../services/people/leave-expiry.service.js';
import { LeaveLedger } from '../services/people/leave-ledger.js';
import { LeaveReportService } from '../services/people/leave-report.service.js';
import { exitParticipants } from '../services/people/employee-exit.js';
import { LeaveRequestService } from '../services/people/leave-request.service.js';
import type { PeopleAccess } from '../services/people/people-access.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';

export type LeaveModule = {
  readonly routers: Router[];
  /** For the HR scheduler: `accrual.runForAllWorkspaces()` / `expiry.runForAllWorkspaces()` (both idempotent, safe daily). */
  readonly accrual: LeaveAccrualService;
  readonly expiry: LeaveExpiryService;
};

/** People > Leave: wires repositories-through-routes for the whole leave domain. */
export function createLeaveModule(deps: {
  sql: UnitOfWork;
  permit: RequirePermissionFactory;
  access: PeopleAccess;
  notifier: PeopleNotifier;
}): LeaveModule {
  const { sql, permit, notifier } = deps;
  const access = new LeaveAccess(deps.access);
  const ledger = new LeaveLedger();

  const compOffs = new LeaveCompOffService(sql, access, ledger, notifier);
  const accrual = new LeaveAccrualService(sql, access, ledger, notifier);
  const expiry = new LeaveExpiryService(sql, access, ledger, notifier, compOffs);
  const requests = new LeaveRequestService(sql, access, ledger, notifier);
  exitParticipants.register({
    name: 'people.leave',
    async onExit(tx, ctx) {
      const { withdrawn, straddling } = await requests.withdrawAfter(tx, ctx.workspaceId, ctx.employeeId, ctx.leaveDate, ctx.actorUserId);
      if (withdrawn + straddling === 0) return null;
      return {
        step: 'leave',
        done: withdrawn,
        summary: withdrawn ? `${withdrawn} future leave request${withdrawn === 1 ? '' : 's'} withdrawn and balance restored.` : 'No future leave to withdraw.',
        followUp: straddling ? `${straddling} leave request${straddling === 1 ? '' : 's'} run past the last working day; shorten or settle them.` : null,
      };
    },
  });

  const router = new LeaveRoutes(
    new LeaveConfigController(new LeaveConfigService(sql, access)),
    new LeaveRequestController(requests),
    new LeaveBalanceController(
      new LeaveBalanceService(sql, access, ledger, notifier),
      accrual,
      new LeaveCarryforwardService(sql, access, ledger, notifier),
    ),
    new LeaveBenefitController(new LeaveEncashmentService(sql, access, ledger, notifier), compOffs, expiry),
    new LeaveReportController(new LeaveReportService(sql, access)),
    permit,
  ).router;

  return { routers: [router], accrual, expiry };
}
