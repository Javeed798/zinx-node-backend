import type { Request, Response } from 'express';

import {
  InvitationPreviewDto,
  InvitationResponseDto,
} from '../dtos/invitation-response.dto.js';
import {
  acceptInvitationBodySchema,
  createInvitationBodySchema,
} from '../dtos/invitation.schema.js';
import { AuthSessionResponseDto } from '../dtos/user-response.dto.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { readPage } from '../http/page.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { InvitationService } from '../services/invitation.service.js';
import { BaseController } from './base.controller.js';

export class InvitationController extends BaseController {
  constructor(private readonly invitations: InvitationService) {
    super();
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const page = readPage(req.query);
    const items = await this.invitations.list(actorOf(req), page);
    this.ok(res, {
      ...items,
      items: items.items.map((item) => new InvitationResponseDto(item)),
    });
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createInvitationBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const created = await this.invitations.create(actorOf(req), parsed.data);
    this.created(res, new InvitationResponseDto(created));
  };

  preview = async (req: Request, res: Response): Promise<void> => {
    const token = tokenOf(req);
    const preview = await this.invitations.preview(token);
    this.ok(res, new InvitationPreviewDto(preview));
  };

  accept = async (req: Request, res: Response): Promise<void> => {
    const parsed = acceptInvitationBodySchema.safeParse(req.body);

    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }

    const result = await this.invitations.accept(tokenOf(req), parsed.data, {
      userAgent: req.get('user-agent') ?? undefined,
      ip: req.ip,
    });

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

  resend = async (req: Request, res: Response): Promise<void> => {
    const item = await this.invitations.resend(actorOf(req), parseUuidParam(req.params.id));
    this.ok(res, new InvitationResponseDto(item));
  };

  revoke = async (req: Request, res: Response): Promise<void> => {
    const item = await this.invitations.revoke(actorOf(req), parseUuidParam(req.params.id));
    this.ok(res, new InvitationResponseDto(item));
  };
}

function tokenOf(req: Request): string {
  const raw = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
  if (typeof raw !== 'string' || raw.length < 16) {
    throw new ValidationError({ token: 'Invitation token is missing' });
  }

  return raw;
}
