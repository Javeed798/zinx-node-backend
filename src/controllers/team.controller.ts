import type { Request, Response } from 'express';

import {
  addTeamMemberBodySchema,
  createTeamBodySchema,
  inviteTeamBodySchema,
  linkProjectBodySchema,
  updateTeamBodySchema,
  updateTeamMemberBodySchema,
} from '../dtos/team.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import type { TeamService } from '../services/team.service.js';
import { BaseController } from './base.controller.js';

export class TeamController extends BaseController {
  constructor(private readonly teams: TeamService) {
    super();
  }

  preview = async (req: Request, res: Response): Promise<void> => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    if (token.length < 20) throw new ValidationError({ token: 'Missing token' });
    this.ok(res, await this.teams.preview(token));
  };

  respondToken = async (req: Request, res: Response): Promise<void> => {
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    const decision = req.body?.decision === 'decline' ? 'decline' : 'accept';
    if (token.length < 20) throw new ValidationError({ token: 'Missing token' });
    this.ok(res, await this.teams.respondByToken(token, decision));
  };

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.teams.overview(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId')));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.teams.list(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId')));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.teams.get(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId'), parseUuidParam(req.params.teamId, 'teamId')),
    );
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createTeamBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.teams.create(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId'), parsed.data));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateTeamBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.teams.update(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.teamId, 'teamId'),
        parsed.data,
      ),
    );
  };

  addMember = async (req: Request, res: Response): Promise<void> => {
    const parsed = addTeamMemberBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.teams.addMember(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.teamId, 'teamId'),
        parsed.data,
      ),
    );
  };

  updateMember = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateTeamMemberBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.teams.updateMember(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.teamId, 'teamId'),
        parseUuidParam(req.params.userId, 'userId'),
        parsed.data,
      ),
    );
  };

  archive = async (req: Request, res: Response): Promise<void> => {
    await this.teams.archive(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.teamId, 'teamId'),
    );
    this.ok(res, { archived: true });
  };

  removeMember = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.teams.removeMember(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.teamId, 'teamId'),
        parseUuidParam(req.params.userId, 'userId'),
      ),
    );
  };

  invite = async (req: Request, res: Response): Promise<void> => {
    const parsed = inviteTeamBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.teams.invite(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.teamId, 'teamId'),
        parsed.data,
      ),
    );
  };

  link = async (req: Request, res: Response): Promise<void> => {
    const parsed = linkProjectBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.teams.link(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.teamId, 'teamId'),
        parsed.data,
      ),
    );
  };

  unlink = async (req: Request, res: Response): Promise<void> => {
    await this.teams.unlink(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.teamId, 'teamId'),
      parseUuidParam(req.params.projectId, 'projectId'),
    );
    this.noContent(res);
  };

  accept = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.teams.respond(actorOf(req), parseUuidParam(req.params.id), 'accept'));
  };

  decline = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.teams.respond(actorOf(req), parseUuidParam(req.params.id), 'decline'));
  };
}
