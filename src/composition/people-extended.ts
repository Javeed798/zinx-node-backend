import type { Router } from 'express';

import { CandidateController } from '../controllers/people/extended/candidate.controller.js';
import {
  BenefitController,
  CompensationController,
  ExpenseController,
  PayrollController,
} from '../controllers/people/extended/finance.controller.js';
import { InterviewController } from '../controllers/people/extended/interview.controller.js';
import { JobController } from '../controllers/people/extended/job.controller.js';
import { OfferController } from '../controllers/people/extended/offer.controller.js';
import { OpsExtendedController } from '../controllers/people/extended/ops.controller.js';
import {
  FeedbackController,
  GoalController,
  ReviewController,
} from '../controllers/people/extended/performance.controller.js';
import { ProbationController } from '../controllers/people/extended/probation.controller.js';
import { PromotionController } from '../controllers/people/extended/promotion.controller.js';
import { TransferController } from '../controllers/people/extended/transfer.controller.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { ExtendedOpsRoutes } from '../routes/people/extended-ops.routes.js';
import { CandidateRoutes } from '../routes/people/extended/candidate.routes.js';
import { InterviewRoutes } from '../routes/people/extended/interview.routes.js';
import { JobRoutes } from '../routes/people/extended/job.routes.js';
import { OfferRoutes } from '../routes/people/extended/offer.routes.js';
import { ProbationRoutes } from '../routes/people/extended/probation.routes.js';
import { PromotionRoutes } from '../routes/people/extended/promotion.routes.js';
import { TransferRoutes } from '../routes/people/extended/transfer.routes.js';
import { FinanceRoutes } from '../routes/people/finance.routes.js';
import { FinanceAccess } from '../finance/access.js';
import { CaptureService } from '../finance/services/capture.service.js';
import { PerformanceRoutes } from '../routes/people/performance.routes.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { CandidateService } from '../services/people/extended/candidate.service.js';
import { ExtendedAccess } from '../services/people/extended/extended-access.js';
import {
  BenefitService,
  CompensationService,
  ExpenseService,
  PayrollService,
} from '../services/people/extended/finance.service.js';
import { InterviewService } from '../services/people/extended/interview.service.js';
import { JobService } from '../services/people/extended/job.service.js';
import { OfferService } from '../services/people/extended/offer.service.js';
import {
  AssetService,
  ComplianceService,
  ContractService,
  EngagementService,
  HrRequestService,
  LearningService,
  PolicyService,
} from '../services/people/extended/ops.service.js';
import {
  FeedbackService,
  GoalService,
  ReviewService,
} from '../services/people/extended/performance.service.js';
import { ProbationService } from '../services/people/extended/probation.service.js';
import { PromotionService } from '../services/people/extended/promotion.service.js';
import { TransferService } from '../services/people/extended/transfer.service.js';
import type { EmploymentChanges } from '../services/people/extended/employment-changes.js';
import type { PeopleAccess } from '../services/people/people-access.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';

export type PeopleExtendedModule = {
  readonly routers: Router[];
};

type ExtendedDeps = {
  readonly sql: UnitOfWork;
  readonly permit: RequirePermissionFactory;
  readonly access: PeopleAccess;
  readonly notifier: PeopleNotifier;
  readonly changes?: EmploymentChanges;
};

/** All `peo_*` extended nav modules (lifecycle, recruitment, performance, finance, ops). */
export function createExtendedModule(deps: ExtendedDeps): PeopleExtendedModule {
  const { sql, permit, access, notifier } = deps;
  const extended = new ExtendedAccess(access);

  const transfers = new TransferService(sql, access, notifier, deps.changes ?? null);
  const promotions = new PromotionService(sql, access, notifier, deps.changes ?? null);
  const probations = new ProbationService(sql, access);
  const jobs = new JobService(sql, access);
  const candidates = new CandidateService(sql, access);
  const interviews = new InterviewService(sql, access);
  const offers = new OfferService(sql, access);

  const reviews = new ReviewService(sql, extended);
  const goals = new GoalService(sql, extended);
  const feedback = new FeedbackService(sql, extended);

  const compensation = new CompensationService(sql, extended);
  const payroll = new PayrollService(sql, extended);
  const benefits = new BenefitService(sql, extended);
  const expenses = new ExpenseService(sql, extended);
  const captures = new CaptureService(sql, new FinanceAccess(access, sql), access);

  const contracts = new ContractService(sql, extended);
  const assets = new AssetService(sql, extended);
  const engagement = new EngagementService(sql, extended);
  const requests = new HrRequestService(sql, extended);
  const compliance = new ComplianceService(sql, extended);
  const policies = new PolicyService(sql, extended);
  const learning = new LearningService(sql, extended);

  const routers: Router[] = [
    new TransferRoutes(new TransferController(transfers), permit).router,
    new PromotionRoutes(new PromotionController(promotions), permit).router,
    new ProbationRoutes(new ProbationController(probations), permit).router,
    new JobRoutes(new JobController(jobs), permit).router,
    new CandidateRoutes(new CandidateController(candidates), permit).router,
    new InterviewRoutes(new InterviewController(interviews), permit).router,
    new OfferRoutes(new OfferController(offers), permit).router,
    new PerformanceRoutes(
      new ReviewController(reviews),
      new GoalController(goals),
      new FeedbackController(feedback),
      permit,
    ).router,
    new FinanceRoutes(
      new CompensationController(compensation),
      new PayrollController(payroll),
      new BenefitController(benefits),
      new ExpenseController(expenses, captures),
      permit,
    ).router,
    new ExtendedOpsRoutes(
      new OpsExtendedController(contracts, assets, engagement, requests, compliance, policies, learning),
      permit,
    ).router,
  ];

  return { routers };
}

/** Alias returning routers only (lifecycle + recruitment slice). */
export function createExtendedPeopleModule(deps: ExtendedDeps): Router[] {
  return createExtendedModule(deps).routers;
}
