import type { Request, Response } from 'express';

import {
  apiKeyCreateSchema,
  customFieldCreateSchema,
  exportJobCreateSchema,
  settingsSectionBodySchemas,
  settingsSectionParamSchema,
  testSlackSchema,
} from '../dtos/workspace-settings.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { WorkspaceSettingsService } from '../services/workspace-settings.service.js';
import { BaseController } from './base.controller.js';

export class WorkspaceSettingsController extends BaseController {
  constructor(private readonly settings: WorkspaceSettingsService) {
    super();
  }

  getProfile = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    this.ok(res, await this.settings.getProfile(actorOf(req), workspaceId));
  };

  patchSection = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    const sectionParsed = settingsSectionParamSchema.safeParse(req.params.section);
    if (!sectionParsed.success) {
      throw new ValidationError(zodDetails(sectionParsed.error));
    }

    const section = sectionParsed.data;
    const schema = settingsSectionBodySchemas[section];
    const bodyParsed = schema.safeParse(req.body ?? {});
    if (!bodyParsed.success) {
      throw new ValidationError(zodDetails(bodyParsed.error));
    }

    this.ok(
      res,
      await this.settings.patchSection(actorOf(req), workspaceId, section, bodyParsed.data),
    );
  };

  getUsage = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    this.ok(res, await this.settings.getUsage(actorOf(req), workspaceId));
  };

  testSlack = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    const parsed = testSlackSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.ok(
      res,
      await this.settings.testSlackWebhook(actorOf(req), workspaceId, parsed.data.message),
    );
  };

  createExport = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    const parsed = exportJobCreateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.created(
      res,
      await this.settings.createExportJob(actorOf(req), workspaceId, parsed.data.scope),
    );
  };

  listExports = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    this.ok(
      res,
      await this.settings.listExportJobs(actorOf(req), workspaceId, readPage(req.query)),
    );
  };

  downloadExport = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    const jobId = parseUuidParam(req.params.jobId, 'jobId');
    const payload = await this.settings.getExportPayload(actorOf(req), workspaceId, jobId);
    res.setHeader('content-type', 'application/json');
    res.setHeader('content-disposition', `attachment; filename="workspace-export-${jobId}.json"`);
    res.send(JSON.stringify(payload, null, 2));
  };

  listApiKeys = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    this.ok(res, await this.settings.listApiKeys(actorOf(req), workspaceId));
  };

  createApiKey = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    const parsed = apiKeyCreateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.created(
      res,
      await this.settings.createApiKey(actorOf(req), workspaceId, {
        name: parsed.data.name,
        scopes: parsed.data.scopes,
        expiresInDays: parsed.data.expiresInDays ?? null,
      }),
    );
  };

  revokeApiKey = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    const keyId = parseUuidParam(req.params.keyId, 'keyId');
    await this.settings.revokeApiKey(actorOf(req), workspaceId, keyId);
    this.noContent(res);
  };

  listCustomFields = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    this.ok(res, await this.settings.listCustomFields(actorOf(req), workspaceId));
  };

  createCustomField = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    const parsed = customFieldCreateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.created(
      res,
      await this.settings.createCustomField(actorOf(req), workspaceId, parsed.data),
    );
  };

  deleteCustomField = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    const fieldId = parseUuidParam(req.params.fieldId, 'fieldId');
    await this.settings.deleteCustomField(actorOf(req), workspaceId, fieldId);
    this.noContent(res);
  };

  listActivity = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    this.ok(
      res,
      await this.settings.listActivity(actorOf(req), workspaceId, readPage(req.query)),
    );
  };

  listLogs = async (req: Request, res: Response): Promise<void> => {
    const workspaceId = parseUuidParam(req.params.id, 'id');
    const query = req.query as Record<string, unknown>;
    this.ok(
      res,
      await this.settings.listLogs(actorOf(req), workspaceId, readPage(req.query), {
        kind: typeof query.kind === 'string' ? query.kind : undefined,
        q: typeof query.q === 'string' ? query.q : undefined,
        level: typeof query.level === 'string' ? query.level : undefined,
        source: typeof query.source === 'string' ? query.source : undefined,
      }),
    );
  };
}
