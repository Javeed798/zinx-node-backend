import type { Request, Response } from 'express';

import {
  createProjectBodySchema,
  inviteProjectMembersBodySchema,
  replacePinsBodySchema,
  updateProjectBodySchema,
  respondInvitationBodySchema,
} from '../dtos/project.schema.js';
import { ValidationError } from '../errors/validation-error.js';
import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import { zodDetails } from '../http/zod-details.js';
import {
  attachTaskFileBodySchema,
  createCheckBodySchema,
  createTaskCommentBodySchema,
  createTaskBodySchema,
  updateCheckBodySchema,
  updateTaskBodySchema,
} from '../dtos/task.schema.js';
import { readPage } from '../http/page.js';
import type { ProjectService } from '../services/project.service.js';
import type { AutomationService } from '../services/automation.service.js';
import type { TaskService } from '../services/task.service.js';
import { BaseController } from './base.controller.js';

export class ProjectController extends BaseController {
  constructor(
    private readonly projects: ProjectService,
    private readonly tasks: TaskService,
    private readonly automations?: AutomationService,
  ) {
    super();
  }

  workspaceInvitations = async (req: Request, res: Response): Promise<void> => {
    const items = await this.projects.workspaceInvitations(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      readPage(req.query),
    );
    this.ok(res, items);
  };

  list = async (req: Request, res: Response): Promise<void> => {
    const items = await this.projects.list(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      readPage(req.query),
      textQuery(req.query.q) || undefined,
    );
    this.ok(res, items);
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createProjectBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    const created = await this.projects.create(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parsed.data,
    );
    this.created(res, created);
  };

  get = async (req: Request, res: Response): Promise<void> => {
    const detail = await this.projects.get(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.projectId, 'projectId'),
    );
    this.ok(res, detail);
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateProjectBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    const updated = await this.projects.update(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.projectId, 'projectId'),
      parsed.data,
    );
    this.ok(res, updated);
  };

  archive = async (req: Request, res: Response): Promise<void> => {
    await this.projects.archive(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.projectId, 'projectId'),
    );
    this.noContent(res);
  };

  activity = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.projects.activity(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        readPage(req.query),
      ),
    );
  };

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.projects.overview(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId')),
    );
  };

  search = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.projects.search(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        textQuery(req.query.q),
      ),
    );
  };

  pins = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.projects.pins(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId')));
  };

  replacePins = async (req: Request, res: Response): Promise<void> => {
    const parsed = replacePinsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.ok(
      res,
      await this.projects.replacePins(actorOf(req), parseUuidParam(req.params.workspaceId, 'workspaceId'), parsed.data),
    );
  };

  board = async (req: Request, res: Response): Promise<void> => {
    const scope = textQuery(req.query.scope);
    if (scope !== 'projects' && scope !== 'tasks' && scope !== 'subtasks') {
      throw new ValidationError({ scope: 'Choose projects, tasks, or subtasks' });
    }
    const projectId = textQuery(req.query.projectId);
    const taskId = textQuery(req.query.taskId);
    this.ok(
      res,
      await this.projects.board(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        scope,
        projectId.length > 0 ? parseUuidParam(projectId, 'projectId') : null,
        taskId.length > 0 ? parseUuidParam(taskId, 'taskId') : null,
      ),
    );
  };

  members = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.projects.members(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        readPage(req.query),
      ),
    );
  };

  teams = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.projects.teams(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
      ),
    );
  };

  invitations = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.projects.invitations(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        readPage(req.query),
        textQuery(req.query.status) || undefined,
      ),
    );
  };

  revokeInvitation = async (req: Request, res: Response): Promise<void> => {
    await this.projects.revokeInvitation(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.projectId, 'projectId'),
      parseUuidParam(req.params.invitationId, 'invitationId'),
    );
    this.noContent(res);
  };

  candidates = async (req: Request, res: Response): Promise<void> => {
    const people = await this.projects.candidates(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.projectId, 'projectId'),
    );
    this.ok(res, people);
  };

  invite = async (req: Request, res: Response): Promise<void> => {
    const parsed = inviteProjectMembersBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    const result = await this.projects.invite(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.projectId, 'projectId'),
      parsed.data,
    );
    this.created(res, result);
  };

  notifications = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.projects.notifications(actorOf(req), readPage(req.query)));
  };

  markRead = async (req: Request, res: Response): Promise<void> => {
    await this.projects.markRead(
      actorOf(req),
      parseUuidParam(req.params.id, 'id'),
    );
    this.noContent(res);
  };

  accept = async (req: Request, res: Response): Promise<void> => {
    const result = await this.projects.respondInApp(
      actorOf(req),
      parseUuidParam(req.params.id, 'id'),
      'accept',
    );
    this.ok(res, result);
  };

  decline = async (req: Request, res: Response): Promise<void> => {
    const result = await this.projects.respondInApp(
      actorOf(req),
      parseUuidParam(req.params.id, 'id'),
      'decline',
    );
    this.ok(res, result);
  };

  listTasks = async (req: Request, res: Response): Promise<void> => {
    const parentId = textQuery(req.query.parentId);
    this.ok(
      res,
      await this.tasks.list(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        {
          parentId: parentId.length > 0 ? parentId : null,
          q: textQuery(req.query.q) || undefined,
          priorityId: textQuery(req.query.priorityId) || undefined,
          assigneeId: textQuery(req.query.assigneeId) || undefined,
          dueOn: textQuery(req.query.dueOn) || undefined,
        },
        readPage(req.query),
      ),
    );
  };

  getTask = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.tasks.get(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        parseUuidParam(req.params.taskId, 'taskId'),
      ),
    );
  };

  createTask = async (req: Request, res: Response): Promise<void> => {
    const parsed = createTaskBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    const workspaceId = parseUuidParam(req.params.workspaceId, 'workspaceId');
    const projectId = parseUuidParam(req.params.projectId, 'projectId');
    const task = await this.tasks.create(actorOf(req), workspaceId, projectId, parsed.data);
    void this.automations
      ?.dispatchAppEvent(workspaceId, 'work.task.created', { task, projectId })
      .catch(() => undefined);
    this.created(res, task);
  };

  updateTask = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateTaskBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.ok(
      res,
      await this.tasks.update(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        parseUuidParam(req.params.taskId, 'taskId'),
        parsed.data,
      ),
    );
  };

  removeTask = async (req: Request, res: Response): Promise<void> => {
    await this.tasks.remove(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.projectId, 'projectId'),
      parseUuidParam(req.params.taskId, 'taskId'),
    );
    this.noContent(res);
  };

  markTask = async (req: Request, res: Response): Promise<void> => {
    const action = req.params.action;
    if (action !== 'start' && action !== 'complete' && action !== 'reopen') {
      throw new ValidationError({ action: 'Use start, complete, or reopen' });
    }
    this.ok(
      res,
      await this.tasks.mark(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        parseUuidParam(req.params.taskId, 'taskId'),
        action,
      ),
    );
  };

  addCheck = async (req: Request, res: Response): Promise<void> => {
    const parsed = createCheckBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.created(
      res,
      await this.tasks.addCheck(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        parseUuidParam(req.params.taskId, 'taskId'),
        parsed.data.label,
      ),
    );
  };

  editCheck = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateCheckBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.ok(
      res,
      await this.tasks.editCheck(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        parseUuidParam(req.params.taskId, 'taskId'),
        parseUuidParam(req.params.checkId, 'checkId'),
        parsed.data,
      ),
    );
  };

  removeCheck = async (req: Request, res: Response): Promise<void> => {
    await this.tasks.removeCheck(
      actorOf(req),
      parseUuidParam(req.params.workspaceId, 'workspaceId'),
      parseUuidParam(req.params.projectId, 'projectId'),
      parseUuidParam(req.params.taskId, 'taskId'),
      parseUuidParam(req.params.checkId, 'checkId'),
    );
    this.noContent(res);
  };

  addTaskComment = async (req: Request, res: Response): Promise<void> => {
    const parsed = createTaskCommentBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.created(
      res,
      await this.tasks.addComment(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        parseUuidParam(req.params.taskId, 'taskId'),
        parsed.data.body,
      ),
    );
  };

  attachTaskFile = async (req: Request, res: Response): Promise<void> => {
    const parsed = attachTaskFileBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    this.created(
      res,
      await this.tasks.attachFile(
        actorOf(req),
        parseUuidParam(req.params.workspaceId, 'workspaceId'),
        parseUuidParam(req.params.projectId, 'projectId'),
        parseUuidParam(req.params.taskId, 'taskId'),
        parsed.data.fileId,
      ),
    );
  };

  preview = async (req: Request, res: Response): Promise<void> => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    if (token.length < 32) {
      throw new ValidationError({ token: 'Invitation token is required' });
    }
    this.ok(res, await this.projects.preview(token));
  };

  respond = async (req: Request, res: Response): Promise<void> => {
    const parsed = respondInvitationBodySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(zodDetails(parsed.error));
    }
    const result = await this.projects.respondByToken(parsed.data.token, parsed.data.decision);
    this.ok(res, result);
  };
}

function textQuery(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
