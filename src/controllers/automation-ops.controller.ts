import type { Request, Response } from 'express';

import {
  alertPolicyBodySchema,
  apiKeyBodySchema,
  commentBodySchema,
  connectorBodySchema,
  invokeApiBodySchema,
  mcpBodySchema,
  opsSettingsBodySchema,
  pinBodySchema,
  promoteBodySchema,
  publishDecisionBodySchema,
  publishRequestBodySchema,
  replayBodySchema,
  snippetBodySchema,
  webhookGuardBodySchema,
} from '../dtos/automation-ops.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { AutomationOpsService } from '../services/automation-ops.service.js';
import type { AutomationService } from '../services/automation.service.js';
import { BaseController } from './base.controller.js';

function bearer(req: Request): string {
  const header = String(req.headers.authorization ?? '');
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  return String(req.headers['x-api-key'] ?? req.params.token ?? '');
}

export class AutomationOpsController extends BaseController {
  constructor(
    private readonly ops: AutomationOpsService,
    private readonly automations: AutomationService,
  ) {
    super();
  }

  private workspace(req: Request) {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  settings = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.settings(actorOf(req), this.workspace(req)));
  };

  saveSettings = async (req: Request, res: Response): Promise<void> => {
    const parsed = opsSettingsBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.ops.saveSettings(actorOf(req), this.workspace(req), parsed.data));
  };

  environments = async (req: Request, res: Response): Promise<void> => {
    const page = req.query.page === undefined ? undefined : readPage(req.query);
    this.ok(
      res,
      await this.ops.listEnvironments(actorOf(req), this.workspace(req), {
        page: page?.page,
        pageSize: page?.pageSize,
      }),
    );
  };

  promote = async (req: Request, res: Response): Promise<void> => {
    const parsed = promoteBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.ops.promote(actorOf(req), this.workspace(req), parsed.data));
  };

  rollback = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.ops.rollback(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.environmentId, 'environmentId'),
        parseUuidParam(req.params.workflowId, 'workflowId'),
      ),
    );
  };

  getGuard = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.getGuard(actorOf(req), this.workspace(req), parseUuidParam(req.params.workflowId, 'workflowId')));
  };

  saveGuard = async (req: Request, res: Response): Promise<void> => {
    const parsed = webhookGuardBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.ops.saveGuard(actorOf(req), this.workspace(req), parseUuidParam(req.params.workflowId, 'workflowId'), parsed.data),
    );
  };

  deadLetters = async (req: Request, res: Response): Promise<void> => {
    const page = req.query.page === undefined ? undefined : readPage(req.query);
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    this.ok(
      res,
      await this.ops.deadLetters(actorOf(req), this.workspace(req), {
        page: page?.page,
        pageSize: page?.pageSize,
        status,
        q,
      }),
    );
  };

  dismissDeadLetter = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.dismissDeadLetter(actorOf(req), this.workspace(req), parseUuidParam(req.params.deadLetterId, 'deadLetterId')));
  };

  replayDeadLetter = async (req: Request, res: Response): Promise<void> => {
    const parsed = replayBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.ops.replayDeadLetter(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.deadLetterId, 'deadLetterId'),
        parsed.data.fromNodeId,
      ),
    );
  };

  replayExecution = async (req: Request, res: Response): Promise<void> => {
    const parsed = replayBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.automations.replayExecution(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.executionId, 'executionId'),
        parsed.data.fromNodeId,
      ),
    );
  };

  alerts = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.listAlerts(actorOf(req), this.workspace(req)));
  };

  createAlert = async (req: Request, res: Response): Promise<void> => {
    const parsed = alertPolicyBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.ops.createAlert(actorOf(req), this.workspace(req), parsed.data));
  };

  updateAlert = async (req: Request, res: Response): Promise<void> => {
    const parsed = alertPolicyBodySchema.partial().safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.ops.updateAlert(actorOf(req), this.workspace(req), parseUuidParam(req.params.policyId, 'policyId'), parsed.data));
  };

  deleteAlert = async (req: Request, res: Response): Promise<void> => {
    await this.ops.deleteAlert(actorOf(req), this.workspace(req), parseUuidParam(req.params.policyId, 'policyId'));
    this.noContent(res);
  };

  snippets = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.listSnippets(actorOf(req), this.workspace(req), req.query));
  };

  createSnippet = async (req: Request, res: Response): Promise<void> => {
    const parsed = snippetBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.ops.saveSnippet(actorOf(req), this.workspace(req), parsed.data));
  };

  updateSnippet = async (req: Request, res: Response): Promise<void> => {
    const parsed = snippetBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.ops.saveSnippet(actorOf(req), this.workspace(req), parsed.data, parseUuidParam(req.params.snippetId, 'snippetId')));
  };

  deleteSnippet = async (req: Request, res: Response): Promise<void> => {
    await this.ops.deleteSnippet(actorOf(req), this.workspace(req), parseUuidParam(req.params.snippetId, 'snippetId'));
    this.noContent(res);
  };

  connectors = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.listConnectors(actorOf(req), this.workspace(req), req.query));
  };

  createConnector = async (req: Request, res: Response): Promise<void> => {
    const parsed = connectorBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.ops.saveConnector(actorOf(req), this.workspace(req), parsed.data));
  };

  updateConnector = async (req: Request, res: Response): Promise<void> => {
    const parsed = connectorBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.ops.saveConnector(actorOf(req), this.workspace(req), parsed.data, parseUuidParam(req.params.connectorId, 'connectorId')),
    );
  };

  deleteConnector = async (req: Request, res: Response): Promise<void> => {
    await this.ops.deleteConnector(actorOf(req), this.workspace(req), parseUuidParam(req.params.connectorId, 'connectorId'));
    this.noContent(res);
  };

  testConnector = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.testConnector(actorOf(req), this.workspace(req), parseUuidParam(req.params.connectorId, 'connectorId')));
  };

  pins = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.listPins(actorOf(req), this.workspace(req), parseUuidParam(req.params.workflowId, 'workflowId')));
  };

  savePin = async (req: Request, res: Response): Promise<void> => {
    const parsed = pinBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.ops.savePin(actorOf(req), this.workspace(req), parseUuidParam(req.params.workflowId, 'workflowId'), parsed.data));
  };

  deletePin = async (req: Request, res: Response): Promise<void> => {
    await this.ops.deletePin(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.workflowId, 'workflowId'),
      String(req.params.nodeId ?? ''),
    );
    this.noContent(res);
  };

  comments = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.listComments(actorOf(req), this.workspace(req), parseUuidParam(req.params.workflowId, 'workflowId')));
  };

  addComment = async (req: Request, res: Response): Promise<void> => {
    const parsed = commentBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.ops.addComment(actorOf(req), this.workspace(req), parseUuidParam(req.params.workflowId, 'workflowId'), parsed.data));
  };

  apiKeys = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.listApiKeys(actorOf(req), this.workspace(req), req.query));
  };

  createApiKey = async (req: Request, res: Response): Promise<void> => {
    const parsed = apiKeyBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.ops.createApiKey(actorOf(req), this.workspace(req), parsed.data));
  };

  revokeApiKey = async (req: Request, res: Response): Promise<void> => {
    await this.ops.revokeApiKey(actorOf(req), this.workspace(req), parseUuidParam(req.params.keyId, 'keyId'));
    this.noContent(res);
  };

  publishRequests = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.listPublishRequests(actorOf(req), this.workspace(req)));
  };

  requestPublish = async (req: Request, res: Response): Promise<void> => {
    const parsed = publishRequestBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(
      res,
      await this.ops.requestPublish(actorOf(req), this.workspace(req), parseUuidParam(req.params.workflowId, 'workflowId'), parsed.data.comment),
    );
  };

  decidePublish = async (req: Request, res: Response): Promise<void> => {
    const parsed = publishDecisionBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.ops.decidePublish(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.requestId, 'requestId'),
        parsed.data.decision,
        parsed.data.comment,
      ),
    );
  };

  map = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.ops.map(actorOf(req), this.workspace(req)));
  };

  invokeApi = async (req: Request, res: Response): Promise<void> => {
    const parsed = invokeApiBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const workspaceId = this.workspace(req);
    await this.ops.resolveApiKey(workspaceId, bearer(req), 'invoke');
    this.ok(
      res,
      await this.automations.invokeApi(workspaceId, parseUuidParam(req.params.workflowId, 'workflowId'), parsed.data.triggerData ?? {}, 'api'),
    );
  };

  mcp = async (req: Request, res: Response): Promise<void> => {
    const parsed = mcpBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const result = await this.ops.mcp(this.workspace(req), bearer(req) || String(req.params.token ?? ''), parsed.data.method, parsed.data.params ?? {});
    this.ok(res, { jsonrpc: '2.0', id: parsed.data.id ?? null, result });
  };
}
