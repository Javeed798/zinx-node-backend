import type { Request, Response } from 'express';

import {
  createNavNodeBodySchema,
  reorderNavNodesBodySchema,
  updateNavNodeBodySchema,
} from '../dtos/nav-node.schema.js';
import {
  NavNodeResponseDto,
  NavTreeItemDto,
} from '../dtos/rbac-response.dto.js';
import type { NavNode } from '../entities/nav-node.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { parseIfMatch, parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { NavService } from '../services/nav.service.js';
import { BaseController } from './base.controller.js';

export class NavController extends BaseController {
  constructor(private readonly navService: NavService) {
    super();
  }

  listTree = async (req: Request, res: Response): Promise<void> => {
    const tree = await this.navService.listTree(
      actorOf(req),
      req.query.includeDeleted === 'true',
    );
    this.ok(res, tree.map((item) => new NavTreeItemDto(item)));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createNavNodeBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const node = await this.navService.create(actorOf(req), parsed.data);
    this.sendNode(res, 201, node);
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const node = await this.navService.getById(
      actorOf(req),
      parseUuidParam(req.params.id),
    );
    this.sendNode(res, 200, node);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateNavNodeBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const node = await this.navService.update(
      actorOf(req),
      parseUuidParam(req.params.id),
      parsed.data,
      parseIfMatch(req),
    );
    this.sendNode(res, 200, node);
  };

  archive = async (req: Request, res: Response): Promise<void> => {
    const node = await this.navService.archive(
      actorOf(req),
      parseUuidParam(req.params.id),
      parseIfMatch(req),
    );
    this.sendNode(res, 200, node);
  };

  restore = async (req: Request, res: Response): Promise<void> => {
    const node = await this.navService.restore(
      actorOf(req),
      parseUuidParam(req.params.id),
      parseIfMatch(req),
    );
    this.sendNode(res, 200, node);
  };

  reorder = async (req: Request, res: Response): Promise<void> => {
    const parsed = reorderNavNodesBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const nodes = await this.navService.reorder(actorOf(req), parsed.data.items);
    this.ok(res, nodes.map((node) => new NavNodeResponseDto(node)));
  };

  private sendNode(res: Response, status: 200 | 201, node: NavNode): void {
    res.set('ETag', `"${node.version}"`);

    if (status === 201) {
      this.created(res, new NavNodeResponseDto(node));
      return;
    }

    this.ok(res, new NavNodeResponseDto(node));
  }
}
