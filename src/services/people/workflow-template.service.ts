import { randomUUID } from 'node:crypto';

import type {
  CreateTemplateBody,
  UpdateTemplateBody,
  WorkflowKind,
} from '../../dtos/people/workflow.schema.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { WorkflowTemplateRepository } from '../../repositories/people/workflow-template.repository.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleAccess } from './people-access.js';
import { DEFAULT_TEMPLATES } from './workflow-defaults.js';
import { assertTemplateTasks, slugFor } from './workflow-common.js';

export class WorkflowTemplateService {
  private readonly templates = new WorkflowTemplateRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
  ) {}

  /** HR lists templates; on first use the starter set is created for the workspace. */
  async list(actor: Actor, workspaceId: string, kind: WorkflowKind, includeInactive: boolean) {
    const needsSeed = await this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      return (await this.templates.count(tx, workspaceId, kind)) === 0;
    });
    if (needsSeed) {
      await this.sql.run(async (tx) => {
        await this.seed(tx, workspaceId, kind, actor.userId);
      });
    }
    return this.sql.read(async (tx) => ({
      items: await this.templates.list(tx, workspaceId, kind, includeInactive),
    }));
  }

  async get(actor: Actor, workspaceId: string, kind: WorkflowKind, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      return this.detail(tx, workspaceId, kind, id);
    });
  }

  async create(actor: Actor, workspaceId: string, kind: WorkflowKind, input: CreateTemplateBody) {
    assertTemplateTasks(kind, input.tasks);
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      await this.assertNameFree(tx, workspaceId, kind, input.name);
      if (input.isDefault === true) await this.templates.clearDefault(tx, workspaceId, kind);
      await this.templates.insert(tx, {
        id,
        workspaceId,
        kind,
        createdBy: actor.userId,
        values: {
          name: input.name,
          description: input.description,
          isDefault: input.isDefault,
          isActive: input.isActive,
          autoAssign: input.autoAssign,
          dueDays: input.dueDays,
          targetRole: input.targetRole,
          separationType: kind === 'offboarding' ? input.separationType ?? null : null,
        },
      });
      await this.templates.replaceTasks(tx, id, input.tasks);
    });
    return this.get(actor, workspaceId, kind, id);
  }

  async update(actor: Actor, workspaceId: string, kind: WorkflowKind, id: string, input: UpdateTemplateBody) {
    if (input.tasks) assertTemplateTasks(kind, input.tasks);
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      const current = await this.templates.find(tx, workspaceId, kind, id);
      if (current === null) throw new NotFoundError('Template', id);
      if (input.name !== undefined) await this.assertNameFree(tx, workspaceId, kind, input.name, id);
      if (input.isDefault === true) await this.templates.clearDefault(tx, workspaceId, kind, id);
      await this.templates.update(tx, workspaceId, id, {
        name: input.name,
        description: input.description,
        isDefault: input.isDefault,
        isActive: input.isActive,
        autoAssign: input.autoAssign,
        dueDays: input.dueDays,
        targetRole: input.targetRole,
        separationType: kind === 'offboarding' ? input.separationType : undefined,
      });
      // Running processes keep the task snapshot they were started with.
      if (input.tasks) await this.templates.replaceTasks(tx, id, input.tasks);
    });
    return this.get(actor, workspaceId, kind, id);
  }

  async remove(actor: Actor, workspaceId: string, kind: WorkflowKind, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      const current = await this.templates.find(tx, workspaceId, kind, id);
      if (current === null) throw new NotFoundError('Template', id);
      await this.templates.softDelete(tx, workspaceId, id);
    });
  }

  /** Idempotent: starter templates are matched by name and never overwritten. */
  async seedDefaults(actor: Actor, workspaceId: string, kind: WorkflowKind) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      const result = await this.seed(tx, workspaceId, kind, actor.userId);
      return { ...result, items: await this.templates.list(tx, workspaceId, kind, true) };
    });
  }

  private async seed(tx: SqlExecutor, workspaceId: string, kind: WorkflowKind, createdBy: string) {
    return seedDefaultTemplates(tx, this.templates, workspaceId, kind, createdBy);
  }

  private async detail(tx: SqlExecutor, workspaceId: string, kind: WorkflowKind, id: string) {
    const row = await this.templates.find(tx, workspaceId, kind, id);
    if (row === null) throw new NotFoundError('Template', id);
    return { ...row, tasks: await this.templates.tasks(tx, id) };
  }

  private async assertNameFree(
    tx: SqlExecutor,
    workspaceId: string,
    kind: WorkflowKind,
    name: string,
    exceptId?: string,
  ): Promise<void> {
    if (await this.templates.nameTaken(tx, workspaceId, kind, name, exceptId)) {
      throw new ConflictError('TEMPLATE_NAME_TAKEN', 'A template with that name already exists');
    }
  }
}

/** Idempotent: starter templates are matched by name and never overwritten. */
export async function seedDefaultTemplates(
  tx: SqlExecutor,
  templates: WorkflowTemplateRepository,
  workspaceId: string,
  kind: WorkflowKind,
  createdBy: string,
): Promise<{ created: number; skipped: number }> {
  let created = 0;
  let skipped = 0;
  const hasDefault = (await templates.list(tx, workspaceId, kind, true)).some((row) => row.isDefault);
  let defaultTaken = hasDefault;
  for (const spec of DEFAULT_TEMPLATES.filter((template) => template.kind === kind)) {
    if (await templates.nameTaken(tx, workspaceId, kind, spec.name)) {
      skipped += 1;
      continue;
    }
    const id = randomUUID();
    const makeDefault = spec.isDefault === true && !defaultTaken;
    if (makeDefault) defaultTaken = true;
    await templates.insert(tx, {
      id,
      workspaceId,
      kind,
      createdBy,
      values: {
        name: spec.name,
        description: spec.description,
        isDefault: makeDefault,
        autoAssign: spec.autoAssign ?? false,
        dueDays: spec.dueDays,
        targetRole: spec.targetRole,
        separationType: spec.separationType ?? null,
      },
    });
    await templates.replaceTasks(tx, id, spec.tasks);
    created += 1;
  }
  return { created, skipped };
}
