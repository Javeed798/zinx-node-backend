import type { Request, Response } from 'express';

import {
  createLeavePolicyBodySchema,
  createLeaveTypeBodySchema,
  listLeavePoliciesQuerySchema,
  listLeaveTypesQuerySchema,
  updateLeavePolicyBodySchema,
  updateLeaveSettingsBodySchema,
  updateLeaveTypeBodySchema,
} from '../../dtos/people/leave-config.schema.js';
import { actorOf } from '../../http/actor.js';
import type { LeaveConfigService } from '../../services/people/leave-config.service.js';
import { BaseController } from '../base.controller.js';
import { idParam, parse, workspaceParam } from './leave-parse.js';

export class LeaveConfigController extends BaseController {
  constructor(private readonly config: LeaveConfigService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.config.overview(actorOf(req), workspaceParam(req)));
  };

  settings = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.config.settings(actorOf(req), workspaceParam(req)));
  };

  updateSettings = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.config.updateSettings(actorOf(req), workspaceParam(req), parse(updateLeaveSettingsBodySchema, req.body)));
  };

  listTypes = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.config.listTypes(actorOf(req), workspaceParam(req), parse(listLeaveTypesQuerySchema, req.query)));
  };

  getType = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.config.getType(actorOf(req), workspaceParam(req), idParam(req, 'typeId')));
  };

  createType = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.config.createType(actorOf(req), workspaceParam(req), parse(createLeaveTypeBodySchema, req.body)));
  };

  updateType = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.config.updateType(actorOf(req), workspaceParam(req), idParam(req, 'typeId'), parse(updateLeaveTypeBodySchema, req.body)),
    );
  };

  removeType = async (req: Request, res: Response): Promise<void> => {
    await this.config.removeType(actorOf(req), workspaceParam(req), idParam(req, 'typeId'));
    this.noContent(res);
  };

  seedTypes = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.config.seedDefaultTypes(actorOf(req), workspaceParam(req)));
  };

  listPolicies = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.config.listPolicies(actorOf(req), workspaceParam(req), parse(listLeavePoliciesQuerySchema, req.query)));
  };

  getPolicy = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.config.getPolicy(actorOf(req), workspaceParam(req), idParam(req, 'policyId')));
  };

  createPolicy = async (req: Request, res: Response): Promise<void> => {
    this.created(res, await this.config.createPolicy(actorOf(req), workspaceParam(req), parse(createLeavePolicyBodySchema, req.body)));
  };

  updatePolicy = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.config.updatePolicy(actorOf(req), workspaceParam(req), idParam(req, 'policyId'), parse(updateLeavePolicyBodySchema, req.body)),
    );
  };

  removePolicy = async (req: Request, res: Response): Promise<void> => {
    await this.config.removePolicy(actorOf(req), workspaceParam(req), idParam(req, 'policyId'));
    this.noContent(res);
  };
}
