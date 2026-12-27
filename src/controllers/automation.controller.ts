import type { Request, Response } from 'express';

import {
  approvalDecisionBodySchema,
  bulkWorkflowBodySchema,
  copilotDraftBodySchema,
  createCredentialBodySchema,
  createDataTableBodySchema,
  dataTableRowBodySchema,
  createFolderBodySchema,
  createTagBodySchema,
  createWorkflowBodySchema,
  executeWorkflowBodySchema,
  publishVersionBodySchema,
  updateCredentialBodySchema,
  updateFolderBodySchema,
  updateTagBodySchema,
  updateWorkflowBodySchema,
} from '../dtos/automation.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { AutomationService } from '../services/automation.service.js';
import { BaseController } from './base.controller.js';

export class AutomationController extends BaseController {
  constructor(private readonly automations: AutomationService) {
    super();
  }

  private workspace(req: Request) {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  listWorkflows = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.listWorkflows(actorOf(req), this.workspace(req), readPage(req.query)));
  };

  getWorkflow = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.automations.getWorkflow(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
      ),
    );
  };

  createWorkflow = async (req: Request, res: Response): Promise<void> => {
    const parsed = createWorkflowBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.automations.createWorkflow(actorOf(req), this.workspace(req), parsed.data));
  };

  updateWorkflow = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateWorkflowBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.automations.updateWorkflow(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
        parsed.data,
      ),
    );
  };

  deleteWorkflow = async (req: Request, res: Response): Promise<void> => {
    await this.automations.deleteWorkflow(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.workflowId, 'workflowId'),
    );
    this.noContent(res);
  };

  duplicateWorkflow = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.automations.duplicateWorkflow(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
      ),
    );
  };

  executeWorkflow = async (req: Request, res: Response): Promise<void> => {
    const parsed = executeWorkflowBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.automations.executeWorkflow(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
        parsed.data,
      ),
    );
  };

  listExecutions = async (req: Request, res: Response): Promise<void> => {
    const workflowId = typeof req.query.workflowId === 'string' ? req.query.workflowId : null;
    this.ok(res, await this.automations.listExecutions(actorOf(req), this.workspace(req), workflowId, readPage(req.query)));
  };

  getExecution = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.automations.getExecution(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.executionId, 'executionId'),
      ),
    );
  };

  nodeCatalog = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.nodeCatalog(actorOf(req), this.workspace(req)));
  };

  appEventCatalog = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.appEventCatalog(actorOf(req), this.workspace(req)));
  };

  usage = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.usage(actorOf(req), this.workspace(req)));
  };

  templates = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.templates(actorOf(req), this.workspace(req), req.query));
  };

  copilotDraft = async (req: Request, res: Response): Promise<void> => {
    const parsed = copilotDraftBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.automations.copilotDraft(actorOf(req), this.workspace(req), parsed.data));
  };

  schedulePreview = async (req: Request, res: Response): Promise<void> => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
    this.ok(res, await this.automations.previewSchedule(actorOf(req), this.workspace(req), body));
  };

  invokeWebhook = async (req: Request, res: Response): Promise<void> => {
    const token = String(req.params.token ?? '');
    const payload =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    this.ok(
      res,
      await this.automations.invokeWebhook(this.workspace(req), token, payload, {
        headers: req.headers as Record<string, unknown>,
        ip: req.ip,
        rawBody: typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}),
      }),
    );
  };

  getPublicForm = async (req: Request, res: Response): Promise<void> => {
    const token = String(req.params.token ?? '');
    this.ok(res, await this.automations.getPublicForm(this.workspace(req), token));
  };

  submitForm = async (req: Request, res: Response): Promise<void> => {
    const token = String(req.params.token ?? '');
    const payload =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    try {
      this.ok(res, await this.automations.invokeForm(this.workspace(req), token, payload));
    } catch (err) {
      if (err instanceof Error && /required|valid email|must be a number/i.test(err.message)) {
        throw new ValidationError({ body: err.message });
      }
      throw err;
    }
  };

  listDataTables = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.listDataTables(actorOf(req), this.workspace(req), req.query));
  };

  createDataTable = async (req: Request, res: Response): Promise<void> => {
    const parsed = createDataTableBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.automations.createDataTable(actorOf(req), this.workspace(req), parsed.data.name));
  };

  renameDataTable = async (req: Request, res: Response): Promise<void> => {
    const parsed = createDataTableBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.automations.renameDataTable(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.tableId, 'tableId'),
        parsed.data.name,
      ),
    );
  };

  deleteDataTable = async (req: Request, res: Response): Promise<void> => {
    await this.automations.deleteDataTable(actorOf(req), this.workspace(req), parseUuidParam(req.params.tableId, 'tableId'));
    this.noContent(res);
  };

  listDataTableRows = async (req: Request, res: Response): Promise<void> => {
    const paged = req.query.page !== undefined && req.query.page !== '' ? readPage(req.query) : null;
    const limit = paged ? paged.pageSize : Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50));
    const offset = paged ? paged.offset : Math.max(0, Number(req.query.offset ?? 0) || 0);
    this.ok(
      res,
      await this.automations.listDataTableRows(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.tableId, 'tableId'),
        limit,
        offset,
      ),
    );
  };

  insertDataTableRow = async (req: Request, res: Response): Promise<void> => {
    const parsed = dataTableRowBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.automations.insertDataTableRow(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.tableId, 'tableId'),
        parsed.data,
      ),
    );
  };

  updateDataTableRow = async (req: Request, res: Response): Promise<void> => {
    const parsed = dataTableRowBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.automations.updateDataTableRow(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.tableId, 'tableId'),
        parseUuidParam(req.params.rowId, 'rowId'),
        parsed.data,
      ),
    );
  };

  deleteDataTableRow = async (req: Request, res: Response): Promise<void> => {
    await this.automations.deleteDataTableRow(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.tableId, 'tableId'),
      parseUuidParam(req.params.rowId, 'rowId'),
    );
    this.noContent(res);
  };

  retryExecution = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.automations.retryExecution(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.executionId, 'executionId'),
      ),
    );
  };

  listCredentials = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.listCredentials(actorOf(req), this.workspace(req), req.query));
  };

  createCredential = async (req: Request, res: Response): Promise<void> => {
    const parsed = createCredentialBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.automations.createCredential(actorOf(req), this.workspace(req), parsed.data));
  };

  updateCredential = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateCredentialBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.automations.updateCredential(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.credentialId, 'credentialId'),
        parsed.data,
      ),
    );
  };

  deleteCredential = async (req: Request, res: Response): Promise<void> => {
    await this.automations.deleteCredential(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.credentialId, 'credentialId'),
    );
    this.noContent(res);
  };

  listApprovals = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.listPendingApprovals(actorOf(req), this.workspace(req), req.query));
  };

  approvalLinkDecision = async (req: Request, res: Response): Promise<void> => {
    const token = String(req.params.token ?? '');
    const { decision } = await this.automations.decideApprovalByLinkToken(token);
    res.status(200);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(this.automations.approvalLinkRedirectHtml(decision));
  };

  telegramApprovalWebhook = async (req: Request, res: Response): Promise<void> => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    await this.automations.handleTelegramApprovalWebhook(
      this.workspace(req),
      parseUuidParam(req.params.credentialId, 'credentialId'),
      body,
    );
    this.ok(res, { ok: true });
  };

  decideApproval = async (req: Request, res: Response): Promise<void> => {
    const parsed = approvalDecisionBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.automations.decideApproval(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.executionId, 'executionId'),
        parsed.data.decision,
        parsed.data.comment ?? null,
      ),
    );
  };

  testCredential = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.automations.testCredential(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.credentialId, 'credentialId'),
      ),
    );
  };

  /* ── Phase 1: Dashboard ─────────────────────────────────────── */

  dashboard = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.dashboardStats(actorOf(req), this.workspace(req)));
  };

  /* ── Phase 1: Folders ──────────────────────────────────────── */

  listFolders = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.listFolders(actorOf(req), this.workspace(req)));
  };

  createFolder = async (req: Request, res: Response): Promise<void> => {
    const parsed = createFolderBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.automations.createFolder(actorOf(req), this.workspace(req), parsed.data));
  };

  updateFolder = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateFolderBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.automations.updateFolder(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.folderId, 'folderId'),
        parsed.data,
      ),
    );
  };

  deleteFolder = async (req: Request, res: Response): Promise<void> => {
    await this.automations.deleteFolder(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.folderId, 'folderId'),
    );
    this.noContent(res);
  };

  /* ── Phase 1: Tags ─────────────────────────────────────────── */

  listTags = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.automations.listTags(actorOf(req), this.workspace(req)));
  };

  createTag = async (req: Request, res: Response): Promise<void> => {
    const parsed = createTagBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.automations.createTag(actorOf(req), this.workspace(req), parsed.data));
  };

  updateTag = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateTagBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.automations.updateTag(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.tagId, 'tagId'),
        parsed.data,
      ),
    );
  };

  deleteTag = async (req: Request, res: Response): Promise<void> => {
    await this.automations.deleteTag(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.tagId, 'tagId'),
    );
    this.noContent(res);
  };

  addTagToWorkflow = async (req: Request, res: Response): Promise<void> => {
    await this.automations.addTagToWorkflow(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.workflowId, 'workflowId'),
      parseUuidParam(req.params.tagId, 'tagId'),
    );
    this.noContent(res);
  };

  removeTagFromWorkflow = async (req: Request, res: Response): Promise<void> => {
    await this.automations.removeTagFromWorkflow(
      actorOf(req),
      this.workspace(req),
      parseUuidParam(req.params.workflowId, 'workflowId'),
      parseUuidParam(req.params.tagId, 'tagId'),
    );
    this.noContent(res);
  };

  /* ── Phase 1: Versions ─────────────────────────────────────── */

  listVersions = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.automations.listVersions(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
      ),
    );
  };

  publishVersion = async (req: Request, res: Response): Promise<void> => {
    const parsed = publishVersionBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(
      res,
      await this.automations.publishVersion(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
        parsed.data.comment ?? null,
      ),
    );
  };

  getVersion = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.automations.getVersion(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
        parseUuidParam(req.params.versionId, 'versionId'),
      ),
    );
  };

  restoreVersion = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.automations.restoreVersion(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.workflowId, 'workflowId'),
        parseUuidParam(req.params.versionId, 'versionId'),
      ),
    );
  };

  /* ── Phase 1: Filtered list & bulk operations ──────────────── */

  listWorkflowsFiltered = async (req: Request, res: Response): Promise<void> => {
    const q = req.query;
    this.ok(
      res,
      await this.automations.listWorkflowsFiltered(actorOf(req), this.workspace(req), {
        search: typeof q.search === 'string' ? q.search : undefined,
        status: typeof q.status === 'string' ? q.status : undefined,
        folderId: typeof q.folderId === 'string' ? q.folderId : undefined,
        tagId: typeof q.tagId === 'string' ? q.tagId : undefined,
        sortBy: typeof q.sortBy === 'string' ? q.sortBy : undefined,
        sortDir: typeof q.sortDir === 'string' ? q.sortDir : undefined,
        page: typeof q.page === 'string' ? Number(q.page) : undefined,
        pageSize: typeof q.pageSize === 'string' ? Number(q.pageSize) : undefined,
      }),
    );
  };

  bulkWorkflowAction = async (req: Request, res: Response): Promise<void> => {
    const parsed = bulkWorkflowBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    const { workflowIds, action } = parsed.data;
    if (action === 'delete') {
      await this.automations.bulkDeleteWorkflows(actorOf(req), this.workspace(req), workflowIds);
    } else {
      await this.automations.bulkUpdateWorkflowStatus(actorOf(req), this.workspace(req), workflowIds, action);
    }
    this.noContent(res);
  };
}
