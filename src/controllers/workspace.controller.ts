import type { Request, Response } from 'express';

import {
  createWorkspaceBodySchema,
  replaceWorkspaceProductsBodySchema,
  updateWorkspaceBodySchema,
} from '../dtos/workspace.schema.js';
import { AuthSessionResponseDto } from '../dtos/user-response.dto.js';
import {
  MemberResponseDto,
  WorkspaceResponseDto,
} from '../dtos/workspace-response.dto.js';
import type { Workspace } from '../entities/workspace.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseIfMatch, parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { AuthService } from '../services/auth.service.js';
import type { WorkspaceProductService } from '../services/workspace-product.service.js';
import type { WorkspaceService } from '../services/workspace.service.js';
import { BaseController } from './base.controller.js';

export class WorkspaceController extends BaseController {
  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly authService: AuthService,
    private readonly workspaceProducts: WorkspaceProductService,
  ) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const page = readPage(req.query);
    const workspaces = await this.workspaceService.list(
      actorOf(req),
      req.query.includeDeleted === 'true',
      page,
    );
    this.ok(res, {
      ...workspaces,
      items: workspaces.items.map((item) => new WorkspaceResponseDto(item)),
    });
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createWorkspaceBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const workspace = await this.workspaceService.create(actorOf(req), parsed.data);
    await this.workspaceProducts.seedNewWorkspace(workspace.id, parsed.data.products ?? undefined);
    this.sendWorkspace(res, 201, workspace);
  };

  listProducts = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.workspaceProducts.list(actorOf(req), parseUuidParam(req.params.id)),
    );
  };

  replaceProducts = async (req: Request, res: Response): Promise<void> => {
    const parsed = replaceWorkspaceProductsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.ok(
      res,
      await this.workspaceProducts.replace(
        actorOf(req),
        parseUuidParam(req.params.id),
        parsed.data.products,
      ),
    );
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const workspace = await this.workspaceService.getById(
      actorOf(req),
      parseUuidParam(req.params.id),
      req.query.includeDeleted === 'true',
    );
    this.sendWorkspace(res, 200, workspace);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateWorkspaceBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const workspace = await this.workspaceService.update(
      actorOf(req),
      parseUuidParam(req.params.id),
      parsed.data,
      parseIfMatch(req),
    );
    this.sendWorkspace(res, 200, workspace);
  };

  archive = async (req: Request, res: Response): Promise<void> => {
    const workspace = await this.workspaceService.archive(
      actorOf(req),
      parseUuidParam(req.params.id),
      parseIfMatch(req),
    );
    this.sendWorkspace(res, 200, workspace);
  };

  activate = async (req: Request, res: Response): Promise<void> => {
    const result = await this.authService.activateWorkspace(
      actorOf(req),
      parseUuidParam(req.params.id),
    );
    this.ok(
      res,
      new AuthSessionResponseDto({
        ...result.tokens,
        user: result.user,
        organization: result.organization,
        workspace: result.workspace,
        onboarding: result.onboarding,
        roleIds: result.roleIds,
        isSuper: result.isSuper,
        isOrgAdmin: result.isOrgAdmin,
        canInvite: result.canInvite,
      }),
    );
  };

  restore = async (req: Request, res: Response): Promise<void> => {
    const workspace = await this.workspaceService.restore(
      actorOf(req),
      parseUuidParam(req.params.id),
      parseIfMatch(req),
    );
    this.sendWorkspace(res, 200, workspace);
  };

  listMembers = async (req: Request, res: Response): Promise<void> => {
    const page = readPage(req.query);
    const members = await this.workspaceService.listMembers(
      actorOf(req),
      parseUuidParam(req.params.id),
      page,
    );
    this.ok(res, {
      ...members,
      items: members.items.map((member) => new MemberResponseDto(member)),
    });
  };

  private sendWorkspace(
    res: Response,
    status: 200 | 201,
    workspace: Workspace,
  ): void {
    res.set('ETag', `"${workspace.version}"`);

    if (status === 201) {
      this.created(res, new WorkspaceResponseDto(workspace));
      return;
    }

    this.ok(res, new WorkspaceResponseDto(workspace));
  }
}
