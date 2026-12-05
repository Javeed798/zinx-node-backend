import type { Request, Response } from 'express';
import type { z } from 'zod';

import { exportQuerySchema } from '../../../dtos/people/extended/common.schema.js';
import {
  assetListQuerySchema,
  complianceListQuerySchema,
  contractListQuerySchema,
  createAssetBodySchema,
  createComplianceBodySchema,
  createContractBodySchema,
  createEngagementSurveyBodySchema,
  createHrRequestBodySchema,
  createLearningCourseBodySchema,
  createPolicyBodySchema,
  engagementListQuerySchema,
  hrRequestListQuerySchema,
  learningListQuerySchema,
  policyListQuerySchema,
  submitEngagementResponseBodySchema,
  updateAssetBodySchema,
  updateComplianceBodySchema,
  updateContractBodySchema,
  updateEngagementSurveyBodySchema,
  updateHrRequestBodySchema,
  updateLearningCourseBodySchema,
  updatePolicyBodySchema,
} from '../../../dtos/people/extended/ops.schema.js';
import { ValidationError } from '../../../errors/validation-error.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import { parseUuidParam } from '../../../http/request-params.js';
import { zodDetails } from '../../../http/zod-details.js';
import type {
  AssetService,
  ComplianceService,
  ContractService,
  EngagementService,
  HrRequestService,
  LearningService,
  PolicyService,
} from '../../../services/people/extended/ops.service.js';
import { BaseController } from '../../base.controller.js';

function parseQuery<T extends z.ZodType>(schema: T, req: Request): z.output<T> {
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
  return parsed.data;
}

function parseBody<T extends z.ZodType>(schema: T, req: Request): z.output<T> {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
  return parsed.data;
}

export class OpsExtendedController extends BaseController {
  constructor(
    private readonly contracts: ContractService,
    private readonly assets: AssetService,
    private readonly engagement: EngagementService,
    private readonly requests: HrRequestService,
    private readonly compliance: ComplianceService,
    private readonly policies: PolicyService,
    private readonly learning: LearningService,
  ) {
    super();
  }

  private ws(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  contractsOverview = async (req: Request, res: Response) => {
    this.ok(res, await this.contracts.overview(actorOf(req), this.ws(req)));
  };
  contractsList = async (req: Request, res: Response) => {
    this.ok(res, await this.contracts.list(actorOf(req), this.ws(req), parseQuery(contractListQuerySchema, req), readPage(req.query)));
  };
  contractsGet = async (req: Request, res: Response) => {
    this.ok(res, await this.contracts.get(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id')));
  };
  contractsCreate = async (req: Request, res: Response) => {
    this.created(res, await this.contracts.create(actorOf(req), this.ws(req), parseBody(createContractBodySchema, req)));
  };
  contractsUpdate = async (req: Request, res: Response) => {
    this.ok(
      res,
      await this.contracts.update(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id'), parseBody(updateContractBodySchema, req)),
    );
  };
  contractsAnalytics = async (req: Request, res: Response) => {
    this.ok(res, await this.contracts.analytics(actorOf(req), this.ws(req)));
  };
  contractsExport = async (req: Request, res: Response) => {
    this.ok(res, await this.contracts.export(actorOf(req), this.ws(req), parseQuery(exportQuerySchema, req)));
  };

  assetsOverview = async (req: Request, res: Response) => {
    this.ok(res, await this.assets.overview(actorOf(req), this.ws(req)));
  };
  assetsList = async (req: Request, res: Response) => {
    this.ok(res, await this.assets.list(actorOf(req), this.ws(req), parseQuery(assetListQuerySchema, req), readPage(req.query)));
  };
  assetsGet = async (req: Request, res: Response) => {
    this.ok(res, await this.assets.get(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id')));
  };
  assetsCreate = async (req: Request, res: Response) => {
    this.created(res, await this.assets.create(actorOf(req), this.ws(req), parseBody(createAssetBodySchema, req)));
  };
  assetsUpdate = async (req: Request, res: Response) => {
    this.ok(
      res,
      await this.assets.update(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id'), parseBody(updateAssetBodySchema, req)),
    );
  };
  assetsAnalytics = async (req: Request, res: Response) => {
    this.ok(res, await this.assets.analytics(actorOf(req), this.ws(req)));
  };
  assetsExport = async (req: Request, res: Response) => {
    this.ok(res, await this.assets.export(actorOf(req), this.ws(req), parseQuery(exportQuerySchema, req)));
  };

  engagementOverview = async (req: Request, res: Response) => {
    this.ok(res, await this.engagement.overview(actorOf(req), this.ws(req)));
  };
  engagementList = async (req: Request, res: Response) => {
    this.ok(res, await this.engagement.list(actorOf(req), this.ws(req), parseQuery(engagementListQuerySchema, req), readPage(req.query)));
  };
  engagementGet = async (req: Request, res: Response) => {
    this.ok(res, await this.engagement.get(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id')));
  };
  engagementCreate = async (req: Request, res: Response) => {
    this.created(res, await this.engagement.create(actorOf(req), this.ws(req), parseBody(createEngagementSurveyBodySchema, req)));
  };
  engagementUpdate = async (req: Request, res: Response) => {
    this.ok(
      res,
      await this.engagement.update(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id'), parseBody(updateEngagementSurveyBodySchema, req)),
    );
  };
  engagementRespond = async (req: Request, res: Response) => {
    this.ok(
      res,
      await this.engagement.submitResponse(
        actorOf(req),
        this.ws(req),
        parseUuidParam(req.params.id, 'id'),
        parseBody(submitEngagementResponseBodySchema, req),
      ),
    );
  };
  engagementAnalytics = async (req: Request, res: Response) => {
    this.ok(res, await this.engagement.analytics(actorOf(req), this.ws(req)));
  };
  engagementExport = async (req: Request, res: Response) => {
    this.ok(res, await this.engagement.export(actorOf(req), this.ws(req)));
  };

  requestsOverview = async (req: Request, res: Response) => {
    this.ok(res, await this.requests.overview(actorOf(req), this.ws(req)));
  };
  requestsList = async (req: Request, res: Response) => {
    this.ok(res, await this.requests.list(actorOf(req), this.ws(req), parseQuery(hrRequestListQuerySchema, req), readPage(req.query)));
  };
  requestsGet = async (req: Request, res: Response) => {
    this.ok(res, await this.requests.get(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id')));
  };
  requestsCreate = async (req: Request, res: Response) => {
    this.created(res, await this.requests.create(actorOf(req), this.ws(req), parseBody(createHrRequestBodySchema, req)));
  };
  requestsUpdate = async (req: Request, res: Response) => {
    this.ok(
      res,
      await this.requests.update(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id'), parseBody(updateHrRequestBodySchema, req)),
    );
  };
  requestsAnalytics = async (req: Request, res: Response) => {
    this.ok(res, await this.requests.analytics(actorOf(req), this.ws(req)));
  };
  requestsExport = async (req: Request, res: Response) => {
    this.ok(res, await this.requests.export(actorOf(req), this.ws(req), parseQuery(exportQuerySchema, req)));
  };

  complianceOverview = async (req: Request, res: Response) => {
    this.ok(res, await this.compliance.overview(actorOf(req), this.ws(req)));
  };
  complianceList = async (req: Request, res: Response) => {
    this.ok(res, await this.compliance.list(actorOf(req), this.ws(req), parseQuery(complianceListQuerySchema, req), readPage(req.query)));
  };
  complianceGet = async (req: Request, res: Response) => {
    this.ok(res, await this.compliance.get(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id')));
  };
  complianceCreate = async (req: Request, res: Response) => {
    this.created(res, await this.compliance.create(actorOf(req), this.ws(req), parseBody(createComplianceBodySchema, req)));
  };
  complianceUpdate = async (req: Request, res: Response) => {
    this.ok(
      res,
      await this.compliance.update(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id'), parseBody(updateComplianceBodySchema, req)),
    );
  };
  complianceAnalytics = async (req: Request, res: Response) => {
    this.ok(res, await this.compliance.analytics(actorOf(req), this.ws(req)));
  };
  complianceExport = async (req: Request, res: Response) => {
    this.ok(res, await this.compliance.export(actorOf(req), this.ws(req), parseQuery(exportQuerySchema, req)));
  };

  policiesOverview = async (req: Request, res: Response) => {
    this.ok(res, await this.policies.overview(actorOf(req), this.ws(req)));
  };
  policiesList = async (req: Request, res: Response) => {
    this.ok(res, await this.policies.list(actorOf(req), this.ws(req), parseQuery(policyListQuerySchema, req), readPage(req.query)));
  };
  policiesGet = async (req: Request, res: Response) => {
    this.ok(res, await this.policies.get(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id')));
  };
  policiesCreate = async (req: Request, res: Response) => {
    this.created(res, await this.policies.create(actorOf(req), this.ws(req), parseBody(createPolicyBodySchema, req)));
  };
  policiesUpdate = async (req: Request, res: Response) => {
    this.ok(
      res,
      await this.policies.update(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id'), parseBody(updatePolicyBodySchema, req)),
    );
  };
  policiesAcknowledge = async (req: Request, res: Response) => {
    this.ok(res, await this.policies.acknowledge(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id')));
  };
  policiesAnalytics = async (req: Request, res: Response) => {
    this.ok(res, await this.policies.analytics(actorOf(req), this.ws(req)));
  };
  policiesExport = async (req: Request, res: Response) => {
    this.ok(res, await this.policies.export(actorOf(req), this.ws(req), parseQuery(exportQuerySchema, req)));
  };

  learningOverview = async (req: Request, res: Response) => {
    this.ok(res, await this.learning.overview(actorOf(req), this.ws(req)));
  };
  learningList = async (req: Request, res: Response) => {
    this.ok(res, await this.learning.list(actorOf(req), this.ws(req), parseQuery(learningListQuerySchema, req), readPage(req.query)));
  };
  learningGet = async (req: Request, res: Response) => {
    this.ok(res, await this.learning.get(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id')));
  };
  learningCreate = async (req: Request, res: Response) => {
    this.created(res, await this.learning.create(actorOf(req), this.ws(req), parseBody(createLearningCourseBodySchema, req)));
  };
  learningUpdate = async (req: Request, res: Response) => {
    this.ok(
      res,
      await this.learning.update(
        actorOf(req),
        this.ws(req),
        parseUuidParam(req.params.id, 'id'),
        parseBody(updateLearningCourseBodySchema, req),
      ),
    );
  };
  learningEnroll = async (req: Request, res: Response) => {
    this.ok(res, await this.learning.enroll(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id')));
  };
  learningComplete = async (req: Request, res: Response) => {
    this.ok(res, await this.learning.complete(actorOf(req), this.ws(req), parseUuidParam(req.params.id, 'id')));
  };
  learningAnalytics = async (req: Request, res: Response) => {
    this.ok(res, await this.learning.analytics(actorOf(req), this.ws(req)));
  };
  learningExport = async (req: Request, res: Response) => {
    this.ok(res, await this.learning.export(actorOf(req), this.ws(req), parseQuery(exportQuerySchema, req)));
  };
}
