import type { Request, Response } from 'express';

import { grantBodySchema } from '../dtos/grant.schema.js';
import {
  RoleNavGrantResponseDto,
  RoleResponseDto,
} from '../dtos/rbac-response.dto.js';
import {
  createRoleBodySchema,
  updateRoleBodySchema,
} from '../dtos/role.schema.js';
import type { Role } from '../entities/role.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseIfMatch, parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { RoleService } from '../services/role.service.js';
import { BaseController } from './base.controller.js';

export class RoleController extends BaseController {
  constructor(private readonly roleService: RoleService) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const page = readPage(req.query);
    const roles = await this.roleService.list(
      actorOf(req),
      req.query.includeDeleted === 'true',
      page,
    );
    this.ok(res, {
      ...roles,
      items: roles.items.map((role) => new RoleResponseDto(role)),
    });
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createRoleBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const role = await this.roleService.create(actorOf(req), parsed.data);
    this.sendRole(res, 201, role);
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const role = await this.roleService.getById(
      actorOf(req),
      parseUuidParam(req.params.id),
    );
    this.sendRole(res, 200, role);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateRoleBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const role = await this.roleService.update(
      actorOf(req),
      parseUuidParam(req.params.id),
      parsed.data,
      parseIfMatch(req),
    );
    this.sendRole(res, 200, role);
  };

  archive = async (req: Request, res: Response): Promise<void> => {
    const role = await this.roleService.archive(
      actorOf(req),
      parseUuidParam(req.params.id),
      parseIfMatch(req),
    );
    this.sendRole(res, 200, role);
  };

  restore = async (req: Request, res: Response): Promise<void> => {
    const role = await this.roleService.restore(
      actorOf(req),
      parseUuidParam(req.params.id),
      parseIfMatch(req),
    );
    this.sendRole(res, 200, role);
  };

  assignUser = async (req: Request, res: Response): Promise<void> => {
    await this.roleService.assignUser(
      actorOf(req),
      parseUuidParam(req.params.id),
      parseUuidParam(req.params.userId, 'userId'),
    );
    this.noContent(res);
  };

  unassignUser = async (req: Request, res: Response): Promise<void> => {
    await this.roleService.unassignUser(
      actorOf(req),
      parseUuidParam(req.params.id),
      parseUuidParam(req.params.userId, 'userId'),
    );
    this.noContent(res);
  };

  effectiveAccess = async (req: Request, res: Response): Promise<void> => {
    const rows = await this.roleService.effectiveAccess(
      actorOf(req),
      parseUuidParam(req.params.userId, 'userId'),
    );
    this.ok(res, rows);
  };

  listForUser = async (req: Request, res: Response): Promise<void> => {
    const roles = await this.roleService.listForUser(
      actorOf(req),
      parseUuidParam(req.params.userId, 'userId'),
    );
    this.ok(res, roles.map((role) => new RoleResponseDto(role)));
  };

  listGrants = async (req: Request, res: Response): Promise<void> => {
    const grants = await this.roleService.listGrants(
      actorOf(req),
      parseUuidParam(req.params.id),
    );
    this.ok(res, grants.map((grant) => new RoleNavGrantResponseDto(grant)));
  };

  setGrant = async (req: Request, res: Response): Promise<void> => {
    const parsed = grantBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const grant = await this.roleService.setGrant(
      actorOf(req),
      parseUuidParam(req.params.id),
      parsed.data.navNodeId,
      parsed.data.level,
    );
    this.created(res, new RoleNavGrantResponseDto(grant));
  };

  removeGrant = async (req: Request, res: Response): Promise<void> => {
    await this.roleService.removeGrant(
      actorOf(req),
      parseUuidParam(req.params.id),
      parseUuidParam(req.params.navNodeId, 'navNodeId'),
    );
    this.noContent(res);
  };

  private sendRole(res: Response, status: 200 | 201, role: Role): void {
    res.set('ETag', `"${role.version}"`);

    if (status === 201) {
      this.created(res, new RoleResponseDto(role));
      return;
    }

    this.ok(res, new RoleResponseDto(role));
  }
}
