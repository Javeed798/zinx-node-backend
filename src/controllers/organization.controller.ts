import type { Request, Response } from 'express';

import {
  OrganizationCreatedResponseDto,
  OrganizationResponseDto,
} from '../dtos/organization-response.dto.js';
import { UserResponseDto } from '../dtos/user-response.dto.js';
import {
  createOrganizationBodySchema,
  updateOrganizationBodySchema,
} from '../dtos/organization.schema.js';
import type { Organization } from '../entities/organization.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseIfMatch } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { OrganizationService } from '../services/organization.service.js';
import { BaseController } from './base.controller.js';

export class OrganizationController extends BaseController {
  constructor(private readonly organizationService: OrganizationService) {
    super();
  }

  listPeople = async (req: Request, res: Response): Promise<void> => {
    const page = readPage(req.query);
    const people = await this.organizationService.listPeople(actorOf(req), page);
    this.ok(res, {
      ...people,
      items: people.items.map((user) => new UserResponseDto(user)),
    });
  };

  getMine = async (req: Request, res: Response): Promise<void> => {
    const organization = await this.organizationService.getMine(actorOf(req));
    this.sendOrganization(res, 200, organization);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createOrganizationBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const organization = await this.organizationService.create(
      actorOf(req),
      parsed.data,
    );
    res.set('ETag', `"${organization.version}"`);
    this.created(res, new OrganizationCreatedResponseDto(organization));
  };

  updateMine = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateOrganizationBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const organization = await this.organizationService.update(
      actorOf(req),
      parsed.data,
      parseIfMatch(req),
    );
    this.sendOrganization(res, 200, organization);
  };

  private sendOrganization(
    res: Response,
    status: 200 | 201,
    organization: Organization,
  ): void {
    res.set('ETag', `"${organization.version}"`);

    if (status === 201) {
      this.created(res, new OrganizationResponseDto(organization));
      return;
    }

    this.ok(res, new OrganizationResponseDto(organization));
  }
}
