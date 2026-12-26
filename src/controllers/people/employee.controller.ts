import type { Request, Response } from 'express';

import {
  createEmployeeBodySchema,
  importMembersBodySchema,
  listEmployeesQuerySchema,
  updateEmployeeBodySchema,
  updateMyProfileBodySchema,
} from '../../dtos/people/employee.schema.js';
import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { readPage } from '../../http/page.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';
import type { EmployeeOverviewService } from '../../services/people/employee-overview.service.js';
import type { EmployeeService } from '../../services/people/employee.service.js';
import { BaseController } from '../base.controller.js';

export class EmployeeController extends BaseController {
  constructor(
    private readonly employees: EmployeeService,
    private readonly overviews: EmployeeOverviewService | null = null,
  ) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    if (!this.overviews) throw new ValidationError({ employeeId: 'Overview is not available' });
    this.ok(
      res,
      await this.overviews.overview(actorOf(req), this.workspace(req), parseUuidParam(req.params.employeeId, 'employeeId')),
    );
  };

  timeline = async (req: Request, res: Response): Promise<void> => {
    if (!this.overviews) throw new ValidationError({ employeeId: 'Timeline is not available' });
    const limit = Number(req.query.limit ?? 100);
    this.ok(
      res,
      await this.overviews.timeline(
        actorOf(req),
        this.workspace(req),
        parseUuidParam(req.params.employeeId, 'employeeId'),
        Number.isFinite(limit) ? limit : 100,
      ),
    );
  };

  private workspace(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const parsed = listEmployeesQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.employees.list(actorOf(req), this.workspace(req), parsed.data, readPage(req.query)));
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.employees.get(actorOf(req), this.workspace(req), parseUuidParam(req.params.employeeId, 'employeeId')));
  };

  me = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, { employee: await this.employees.me(actorOf(req), this.workspace(req)) });
  };

  ensureMe = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, { employee: await this.employees.ensureMe(actorOf(req), this.workspace(req)) });
  };

  updateMe = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateMyProfileBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.employees.updateMe(actorOf(req), this.workspace(req), parsed.data));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const parsed = createEmployeeBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.created(res, await this.employees.create(actorOf(req), this.workspace(req), parsed.data));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const parsed = updateEmployeeBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(
      res,
      await this.employees.update(actorOf(req), this.workspace(req), parseUuidParam(req.params.employeeId, 'employeeId'), parsed.data),
    );
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.employees.remove(actorOf(req), this.workspace(req), parseUuidParam(req.params.employeeId, 'employeeId'));
    this.noContent(res);
  };

  options = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.employees.options(actorOf(req), this.workspace(req)));
  };

  stats = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.employees.stats(actorOf(req), this.workspace(req)));
  };

  exportCsv = async (req: Request, res: Response): Promise<void> => {
    const parsed = listEmployeesQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.employees.export(actorOf(req), this.workspace(req), parsed.data));
  };

  headcount =
    (kind: 'department' | 'designation') =>
    async (req: Request, res: Response): Promise<void> => {
      this.ok(res, await this.employees.headcount(actorOf(req), this.workspace(req), kind));
    };

  orgChart = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.employees.orgChart(actorOf(req), this.workspace(req)));
  };

  importable = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.employees.importable(actorOf(req), this.workspace(req)));
  };

  importMembers = async (req: Request, res: Response): Promise<void> => {
    const parsed = importMembersBodySchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.employees.importMembers(actorOf(req), this.workspace(req), parsed.data));
  };
}
