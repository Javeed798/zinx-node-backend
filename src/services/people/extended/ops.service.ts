import { randomUUID } from 'node:crypto';

import type {
  AssetListQuery,
  ComplianceListQuery,
  ContractListQuery,
  CreateAssetBody,
  CreateComplianceBody,
  CreateContractBody,
  CreateEngagementSurveyBody,
  CreateHrRequestBody,
  CreateLearningCourseBody,
  CreatePolicyBody,
  EngagementListQuery,
  HrRequestListQuery,
  LearningListQuery,
  PolicyListQuery,
  SubmitEngagementResponseBody,
  UpdateAssetBody,
  UpdateComplianceBody,
  UpdateContractBody,
  UpdateEngagementSurveyBody,
  UpdateHrRequestBody,
  UpdateLearningCourseBody,
  UpdatePolicyBody,
} from '../../../dtos/people/extended/ops.schema.js';
import type { ExportQuery } from '../../../dtos/people/extended/common.schema.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { ValidationError } from '../../../errors/validation-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import {
  AssetRepository,
  ComplianceRepository,
  ContractRepository,
  EngagementRepository,
  HrRequestRepository,
  LearningRepository,
  PolicyRepository,
} from '../../../repositories/people/extended/ops.repository.js';
import { TimeEmployeeRepository } from '../../../repositories/people/time/time-employee.repository.js';
import type { Actor } from '../../../types/actor.js';
import { peopleEvents } from '../people-events.js';
import { ExtendedAccess, toCsv, type ListScopeMode } from './extended-access.js';

export const CONTRACTS_SLUG = 'people.contracts';
export const ASSETS_SLUG = 'people.assets-home';
export const ENGAGEMENT_SLUG = 'people.engagement-home';
export const REQUESTS_SLUG = 'people.requests';
export const COMPLIANCE_SLUG = 'people.compliance-home';
export const POLICIES_SLUG = 'people.policies';
export const LEARNING_SLUG = 'people.learning-home';

type OverviewBase = {
  isHr: boolean;
  isManager: boolean;
  selfEmployeeId: string | null;
  byStatus: Record<string, number>;
  total: number;
};

function countsToMap(rows: { status: string; count: number }[]): Record<string, number> {
  return Object.fromEntries(rows.map((r) => [r.status, r.count]));
}

function sumCounts(map: Record<string, number>): number {
  return Object.values(map).reduce((a, b) => a + b, 0);
}

export class ContractService {
  private readonly repo = new ContractRepository();
  private readonly employees = new TimeEmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string): Promise<OverviewBase> {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CONTRACTS_SLUG);
      const vis = await this.access.visibility(tx, scope, scope.isHr ? 'all' : 'mine');
      const rows = await this.repo.overview(tx, workspaceId, vis.employeeIds);
      const byStatus = countsToMap(rows);
      return {
        isHr: scope.isHr,
        isManager: scope.isManager,
        selfEmployeeId: scope.selfEmployeeId,
        byStatus,
        total: sumCounts(byStatus),
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ContractListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CONTRACTS_SLUG);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const found = await this.repo.list(
        tx,
        workspaceId,
        {
          employeeIds: vis.employeeIds,
          status: query.status,
          q: query.q,
          from: query.from,
          to: query.to,
          employeeId: query.employeeId,
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CONTRACTS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Contract', id);
      const emp = await this.employees.find(tx, workspaceId, row.employeeId);
      if (emp) this.access.requireView(scope, emp);
      else this.access.requireHrOrSelf(scope, row.employeeId);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateContractBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CONTRACTS_SLUG);
      this.access.requireUpdate(scope);
      const emp = await this.employees.find(tx, workspaceId, input.employeeId);
      if (emp === null) throw new ValidationError({ employeeId: 'Unknown employee' });
      await this.repo.insert(tx, id, workspaceId, actor.userId, {
        employeeId: input.employeeId,
        contractType: input.contractType ?? 'employment',
        title: input.title,
        startDate: input.startDate,
        endDate: input.endDate ?? null,
        termsSummary: input.termsSummary ?? null,
        documentId: input.documentId ?? null,
      });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdateContractBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CONTRACTS_SLUG);
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Contract', id);
      if (scope.isHr) {
        await this.repo.patch(tx, workspaceId, id, input);
        return;
      }
      throw new ValidationError({ status: 'Only HR can edit contracts' });
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.overview(actor, workspaceId);
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, CONTRACTS_SLUG);
      this.access.requireManagerOrHr(scope);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const rows = await this.repo.exportRows(tx, workspaceId, {
        employeeIds: vis.employeeIds,
        status: query.status,
        from: query.from,
        to: query.to,
      });
      const csv = toCsv(
        ['id', 'employee', 'email', 'title', 'type', 'start', 'end', 'status'],
        rows.map((r) => [r.id, r.employeeName, r.employeeEmail, r.title, r.contractType, r.startDate, r.endDate ?? '', r.status]),
      );
      return { url: null, rows, csv };
    });
  }
}

export class AssetService {
  private readonly repo = new AssetRepository();
  private readonly employees = new TimeEmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  private assigneeFilter(scope: Awaited<ReturnType<ExtendedAccess['visibility']>>, mode: ListScopeMode) {
    if (mode === 'all') return null;
    return scope.employeeIds;
  }

  async overview(actor: Actor, workspaceId: string): Promise<OverviewBase> {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ASSETS_SLUG);
      const vis = await this.access.visibility(tx, scope, scope.isHr ? 'all' : 'mine');
      const assigneeIds = scope.isHr ? null : vis.employeeIds;
      const rows = await this.repo.overview(tx, workspaceId, assigneeIds);
      const byStatus = countsToMap(rows);
      return {
        isHr: scope.isHr,
        isManager: scope.isManager,
        selfEmployeeId: scope.selfEmployeeId,
        byStatus,
        total: sumCounts(byStatus),
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: AssetListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ASSETS_SLUG);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const assigneeIds = query.scope === 'all' && scope.isHr ? null : vis.employeeIds;
      const found = await this.repo.list(
        tx,
        workspaceId,
        { assigneeIds, status: query.status, category: query.category, q: query.q },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ASSETS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Asset', id);
      if (row.assignedTo && row.managerId !== null) {
        const emp = await this.employees.find(tx, workspaceId, row.assignedTo);
        if (emp) this.access.requireView(scope, emp);
      } else if (!scope.isHr) {
        this.access.requireHr(scope);
      }
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateAssetBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ASSETS_SLUG);
      this.access.requireUpdate(scope);
      if (input.assignedTo) {
        const emp = await this.employees.find(tx, workspaceId, input.assignedTo);
        if (emp === null) throw new ValidationError({ assignedTo: 'Unknown employee' });
      }
      await this.repo.insert(tx, id, workspaceId, actor.userId, { ...input });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdateAssetBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ASSETS_SLUG);
      this.access.requireUpdate(scope);
      if ((await this.repo.find(tx, workspaceId, id)) === null) throw new NotFoundError('Asset', id);
      await this.repo.patch(tx, workspaceId, id, input);
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.overview(actor, workspaceId);
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ASSETS_SLUG);
      this.access.requireManagerOrHr(scope);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const assigneeIds = query.scope === 'all' && scope.isHr ? null : vis.employeeIds;
      const rows = await this.repo.exportRows(tx, workspaceId, { assigneeIds, status: query.status });
      const csv = toCsv(
        ['tag', 'name', 'category', 'assignee', 'status', 'serial'],
        rows.map((r) => [r.assetTag, r.name, r.category, r.assigneeName ?? '', r.status, r.serialNumber ?? '']),
      );
      return { url: null, rows, csv };
    });
  }
}

export class EngagementService {
  private readonly repo = new EngagementRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ENGAGEMENT_SLUG);
      const byStatus = countsToMap(await this.repo.overview(tx, workspaceId));
      const pulse = await this.repo.analytics(tx, workspaceId);
      return {
        isHr: scope.isHr,
        isManager: scope.isManager,
        selfEmployeeId: scope.selfEmployeeId,
        byStatus,
        total: sumCounts(byStatus),
        openSurveys: pulse.openSurveys,
        totalResponses: pulse.totalResponses,
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: EngagementListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ENGAGEMENT_SLUG);
      const hrView = scope.isHr && query.scope !== 'mine';
      const found = await this.repo.listSurveys(
        tx,
        workspaceId,
        { status: hrView ? query.status : 'open', q: query.q },
        page.pageSize,
        page.offset,
      );
      if (!hrView) {
        found.items = found.items.filter((s) => s.status === 'open' || s.status === 'closed');
      }
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ENGAGEMENT_SLUG);
      const row = await this.repo.findSurvey(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Survey', id);
      if (!scope.isHr && row.status !== 'open') {
        throw new NotFoundError('Survey', id);
      }
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateEngagementSurveyBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ENGAGEMENT_SLUG);
      this.access.requireUpdate(scope);
      await this.repo.insertSurvey(tx, id, workspaceId, actor.userId, { ...input });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdateEngagementSurveyBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ENGAGEMENT_SLUG);
      this.access.requireUpdate(scope);
      if ((await this.repo.findSurvey(tx, workspaceId, id)) === null) throw new NotFoundError('Survey', id);
      await this.repo.patchSurvey(tx, workspaceId, id, input);
    });
    return this.get(actor, workspaceId, id);
  }

  async submitResponse(actor: Actor, workspaceId: string, surveyId: string, input: SubmitEngagementResponseBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ENGAGEMENT_SLUG);
      const employeeId = this.access.requireSelf(scope);
      const survey = await this.repo.findSurvey(tx, workspaceId, surveyId);
      if (survey === null || survey.status !== 'open') {
        throw new ValidationError({ surveyId: 'Survey is not open for responses' });
      }
      await this.repo.upsertResponse(tx, id, surveyId, employeeId, input.answers);
    });
    return { ok: true };
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ENGAGEMENT_SLUG);
      this.access.requireManagerOrHr(scope);
      return this.repo.analytics(tx, workspaceId);
    });
  }

  async export(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, ENGAGEMENT_SLUG);
      this.access.requireManagerOrHr(scope);
      const rows = (await this.repo.listSurveys(tx, workspaceId, {}, 10_000, 0)).items;
      const csv = toCsv(
        ['id', 'title', 'status', 'responses', 'opens', 'closes'],
        rows.map((r) => [r.id, r.title, r.status, r.responseCount, r.opensAt ?? '', r.closesAt ?? '']),
      );
      return { url: null, rows, csv };
    });
  }
}

export class HrRequestService {
  private readonly repo = new HrRequestRepository();
  private readonly employees = new TimeEmployeeRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string): Promise<OverviewBase> {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REQUESTS_SLUG);
      const vis = await this.access.visibility(tx, scope, scope.isHr ? 'all' : 'mine');
      const rows = await this.repo.overview(tx, workspaceId, vis.employeeIds);
      const byStatus = countsToMap(rows);
      return {
        isHr: scope.isHr,
        isManager: scope.isManager,
        selfEmployeeId: scope.selfEmployeeId,
        byStatus,
        total: sumCounts(byStatus),
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: HrRequestListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REQUESTS_SLUG);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const found = await this.repo.list(
        tx,
        workspaceId,
        {
          employeeIds: vis.employeeIds,
          status: query.status,
          kind: query.kind,
          priority: query.priority,
          q: query.q,
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REQUESTS_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Request', id);
      const emp = await this.employees.find(tx, workspaceId, row.employeeId);
      if (emp) this.access.requireView(scope, emp);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateHrRequestBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REQUESTS_SLUG);
      const employeeId = input.employeeId ?? this.access.requireSelf(scope);
      if (!scope.isHr && employeeId !== scope.selfEmployeeId) {
        throw new ValidationError({ employeeId: 'You can only file requests for yourself' });
      }
      const emp = await this.employees.find(tx, workspaceId, employeeId);
      if (emp === null) throw new ValidationError({ employeeId: 'Unknown employee' });
      await this.repo.insert(tx, id, workspaceId, {
        employeeId,
        kind: input.kind ?? 'general',
        title: input.title,
        body: input.body,
        priority: input.priority ?? 'medium',
      });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdateHrRequestBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REQUESTS_SLUG);
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Request', id);
      if (scope.isHr) {
        await this.repo.patch(tx, workspaceId, id, input);
        return;
      }
      if (existing.employeeId !== scope.selfEmployeeId) {
        throw new ValidationError({ status: 'You can only update your own requests' });
      }
      const patch: UpdateHrRequestBody = {};
      if (input.title !== undefined) patch.title = input.title;
      if (input.body !== undefined) patch.body = input.body;
      if (input.priority !== undefined) patch.priority = input.priority;
      if (input.status === 'cancelled') patch.status = 'cancelled';
      await this.repo.patch(tx, workspaceId, id, patch);
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.overview(actor, workspaceId);
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, REQUESTS_SLUG);
      this.access.requireManagerOrHr(scope);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const rows = await this.repo.exportRows(tx, workspaceId, { employeeIds: vis.employeeIds, status: query.status });
      const csv = toCsv(
        ['id', 'employee', 'kind', 'title', 'priority', 'status', 'created'],
        rows.map((r) => [r.id, r.employeeName, r.kind, r.title, r.priority, r.status, r.createdAt]),
      );
      return { url: null, rows, csv };
    });
  }
}

export class ComplianceService {
  private readonly repo = new ComplianceRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string): Promise<OverviewBase> {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPLIANCE_SLUG);
      const vis = await this.access.visibility(tx, scope, scope.isHr ? 'all' : 'mine');
      const ownerIds = scope.isHr ? null : vis.employeeIds;
      const rows = await this.repo.overview(tx, workspaceId, ownerIds);
      const byStatus = countsToMap(rows);
      return {
        isHr: scope.isHr,
        isManager: scope.isManager,
        selfEmployeeId: scope.selfEmployeeId,
        byStatus,
        total: sumCounts(byStatus),
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: ComplianceListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPLIANCE_SLUG);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const ownerIds = query.scope === 'all' && scope.isHr ? null : vis.employeeIds;
      const found = await this.repo.list(
        tx,
        workspaceId,
        {
          ownerIds,
          status: query.status,
          category: query.category,
          q: query.q,
          from: query.from,
          to: query.to,
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPLIANCE_SLUG);
      const row = await this.repo.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Compliance item', id);
      if (!scope.isHr && row.ownerId !== scope.selfEmployeeId) {
        this.access.requireManagerOrHr(scope);
      }
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateComplianceBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPLIANCE_SLUG);
      this.access.requireUpdate(scope);
      await this.repo.insert(tx, id, workspaceId, actor.userId, { ...input });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdateComplianceBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPLIANCE_SLUG);
      const existing = await this.repo.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Compliance item', id);
      if (scope.isHr) {
        await this.repo.patch(tx, workspaceId, id, input);
        return;
      }
      if (existing.ownerId === scope.selfEmployeeId) {
        await this.repo.patch(tx, workspaceId, id, {
          status: input.status,
          evidenceRef: input.evidenceRef,
          notes: input.notes,
        });
        return;
      }
      this.access.requireUpdate(scope);
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.overview(actor, workspaceId);
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, COMPLIANCE_SLUG);
      this.access.requireManagerOrHr(scope);
      const vis = await this.access.visibility(tx, scope, query.scope as ListScopeMode);
      const ownerIds = query.scope === 'all' && scope.isHr ? null : vis.employeeIds;
      const rows = await this.repo.exportRows(tx, workspaceId, { ownerIds, status: query.status });
      const csv = toCsv(
        ['id', 'title', 'category', 'owner', 'due', 'status'],
        rows.map((r) => [r.id, r.title, r.category, r.ownerName ?? '', r.dueDate ?? '', r.status]),
      );
      return { url: null, rows, csv };
    });
  }
}

export class PolicyService {
  private readonly repo = new PolicyRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, POLICIES_SLUG);
      const status = scope.isHr ? undefined : 'published';
      const byStatus = countsToMap(await this.repo.overview(tx, workspaceId, status));
      const pulse = await this.repo.analytics(tx, workspaceId, scope.selfEmployeeId);
      return {
        isHr: scope.isHr,
        isManager: scope.isManager,
        selfEmployeeId: scope.selfEmployeeId,
        byStatus,
        total: sumCounts(byStatus),
        publishedCount: pulse.publishedCount,
        acknowledgementCount: pulse.acknowledgementCount,
        pendingAcknowledgements: pulse.pendingAcknowledgements,
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: PolicyListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, POLICIES_SLUG);
      const hrView = scope.isHr && query.scope !== 'mine';
      const found = await this.repo.list(
        tx,
        workspaceId,
        {
          status: hrView ? query.status : 'published',
          category: query.category,
          q: query.q,
          viewerEmployeeId: scope.selfEmployeeId,
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, POLICIES_SLUG);
      const row = await this.repo.find(tx, workspaceId, id, scope.selfEmployeeId);
      if (row === null) throw new NotFoundError('Policy', id);
      if (!scope.isHr && row.status !== 'published') throw new NotFoundError('Policy', id);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreatePolicyBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, POLICIES_SLUG);
      this.access.requireUpdate(scope);
      await this.repo.insert(tx, id, workspaceId, actor.userId, { ...input });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdatePolicyBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, POLICIES_SLUG);
      this.access.requireUpdate(scope);
      if ((await this.repo.find(tx, workspaceId, id, scope.selfEmployeeId)) === null) {
        throw new NotFoundError('Policy', id);
      }
      await this.repo.patch(tx, workspaceId, id, input);
    });
    return this.get(actor, workspaceId, id);
  }

  async acknowledge(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, POLICIES_SLUG);
      const employeeId = this.access.requireSelf(scope);
      const row = await this.repo.find(tx, workspaceId, id, employeeId);
      if (row === null || row.status !== 'published') {
        throw new ValidationError({ policyId: 'Policy is not published' });
      }
      await this.repo.acknowledge(tx, randomUUID(), workspaceId, id, employeeId);
      await peopleEvents.emit(tx, { type: 'policy.acknowledged', workspaceId, employeeId, actorUserId: actor.userId, policyId: id });
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.overview(actor, workspaceId);
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, POLICIES_SLUG);
      this.access.requireManagerOrHr(scope);
      const rows = await this.repo.exportRows(tx, workspaceId, { status: query.status });
      const csv = toCsv(
        ['id', 'title', 'category', 'status', 'effective', 'acknowledgements'],
        rows.map((r) => [r.id, r.title, r.category, r.status, r.effectiveDate ?? '', r.acknowledgementCount]),
      );
      return { url: null, rows, csv };
    });
  }
}

export class LearningService {
  private readonly repo = new LearningRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: ExtendedAccess,
  ) {}

  async overview(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LEARNING_SLUG);
      const status = scope.isHr ? undefined : 'open';
      const byStatus = countsToMap(await this.repo.overview(tx, workspaceId, status));
      const pulse = await this.repo.analytics(tx, workspaceId, scope.selfEmployeeId);
      return {
        isHr: scope.isHr,
        isManager: scope.isManager,
        selfEmployeeId: scope.selfEmployeeId,
        byStatus,
        total: sumCounts(byStatus),
        openCourses: pulse.openCourses,
        enrollmentCount: pulse.enrollmentCount,
        myEnrollments: pulse.myEnrollments,
        myCompleted: pulse.myCompleted,
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: LearningListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LEARNING_SLUG);
      const hrView = scope.isHr && query.scope !== 'mine';
      const found = await this.repo.list(
        tx,
        workspaceId,
        {
          status: hrView ? query.status : 'open',
          category: query.category,
          q: query.q,
          viewerEmployeeId: scope.selfEmployeeId,
        },
        page.pageSize,
        page.offset,
      );
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LEARNING_SLUG);
      const row = await this.repo.find(tx, workspaceId, id, scope.selfEmployeeId);
      if (row === null) throw new NotFoundError('Course', id);
      if (!scope.isHr && row.status !== 'open') throw new NotFoundError('Course', id);
      return row;
    });
  }

  async create(actor: Actor, workspaceId: string, input: CreateLearningCourseBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LEARNING_SLUG);
      this.access.requireUpdate(scope);
      await this.repo.insert(tx, id, workspaceId, actor.userId, { ...input });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, input: UpdateLearningCourseBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LEARNING_SLUG);
      this.access.requireUpdate(scope);
      if ((await this.repo.find(tx, workspaceId, id, scope.selfEmployeeId)) === null) {
        throw new NotFoundError('Course', id);
      }
      await this.repo.patch(tx, workspaceId, id, input);
    });
    return this.get(actor, workspaceId, id);
  }

  async enroll(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LEARNING_SLUG);
      const employeeId = this.access.requireSelf(scope);
      const row = await this.repo.find(tx, workspaceId, id, employeeId);
      if (row === null || row.status !== 'open') {
        throw new ValidationError({ courseId: 'Course is not open for enrollment' });
      }
      await this.repo.enroll(tx, randomUUID(), workspaceId, id, employeeId);
    });
    return this.get(actor, workspaceId, id);
  }

  async complete(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LEARNING_SLUG);
      const employeeId = this.access.requireSelf(scope);
      const row = await this.repo.find(tx, workspaceId, id, employeeId);
      if (row === null || row.status !== 'open') {
        throw new ValidationError({ courseId: 'Course is not open' });
      }
      const updated = await this.repo.complete(tx, workspaceId, id, employeeId);
      if (!updated) throw new ValidationError({ courseId: 'Enroll before marking complete' });
      await peopleEvents.emit(tx, { type: 'course.completed', workspaceId, employeeId, actorUserId: actor.userId, courseId: id });
    });
    return this.get(actor, workspaceId, id);
  }

  async analytics(actor: Actor, workspaceId: string) {
    return this.overview(actor, workspaceId);
  }

  async export(actor: Actor, workspaceId: string, query: ExportQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, LEARNING_SLUG);
      this.access.requireManagerOrHr(scope);
      const rows = await this.repo.exportRows(tx, workspaceId, { status: query.status });
      const csv = toCsv(
        ['id', 'title', 'category', 'status', 'hours', 'enrollments'],
        rows.map((r) => [r.id, r.title, r.category, r.status, r.durationHours ?? '', r.enrollmentCount]),
      );
      return { url: null, rows, csv };
    });
  }
}
