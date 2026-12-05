import type { Request, Response } from 'express';

import { VisibleNavItemDto } from '../dtos/rbac-response.dto.js';
import { actorOf } from '../http/actor.js';
import type { NavService } from '../services/nav.service.js';
import { BaseController } from './base.controller.js';

export class MeNavController extends BaseController {
  constructor(private readonly navService: NavService) {
    super();
  }

  nav = async (req: Request, res: Response): Promise<void> => {
    const tree = await this.navService.visibleTree(actorOf(req));
    this.ok(res, tree.map((item) => new VisibleNavItemDto(item)));
  };
}
