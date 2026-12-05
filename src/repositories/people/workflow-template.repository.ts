import { randomUUID } from 'node:crypto';

import { IsNull } from 'typeorm';

import { orm } from '../../database/orm.js';
import type { FormField } from '../../dtos/people/workflow-task-data.js';
import type { TemplateTaskInput } from '../../dtos/people/workflow.schema.js';
import { PeoWorkflowTemplateRecord } from '../../persistence/peo-workflow-template.record.js';
import { PeoWorkflowTemplateTaskRecord } from '../../persistence/peo-workflow-template-task.record.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

export type TemplateTaskRow = {
  id: string;
  templateId: string;
  position: number;
  name: string;
  description: string | null;
  taskType: string;
  isRequired: boolean;
  assigneeRole: string;
  dueAnchor: string;
  dueOffsetDays: number | null;
  requiresReview: boolean;
  dependsOnPosition: number | null;
  estimatedMinutes: number | null;
  instructions: string | null;
  externalUrl: string | null;
  formFields: FormField[] | null;
};

export type TemplateRow = {
  id: string;
  workspaceId: string;
  kind: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  isActive: boolean;
  autoAssign: boolean;
  dueDays: number;
  targetRole: string | null;
  separationType: string | null;
  taskCount: number;
  usageCount: number;
  createdAt: Date;
  updatedAt: Date;
};

export type TemplateWrite = {
  name?: string;
  description?: string | null;
  isDefault?: boolean;
  isActive?: boolean;
  autoAssign?: boolean;
  dueDays?: number;
  targetRole?: string | null;
  separationType?: string | null;
};

const COLUMN_BY_FIELD: Record<keyof TemplateWrite, string> = {
  name: 'name',
  description: 'description',
  isDefault: 'is_default',
  isActive: 'is_active',
  autoAssign: 'auto_assign',
  dueDays: 'due_days',
  targetRole: 'target_role',
  separationType: 'separation_type',
};

const SELECT = `
  SELECT t.id,
         t.workspace_id AS "workspaceId",
         t.kind,
         t.name,
         t.description,
         t.is_default AS "isDefault",
         t.is_active AS "isActive",
         t.auto_assign AS "autoAssign",
         t.due_days AS "dueDays",
         t.target_role AS "targetRole",
         t.separation_type AS "separationType",
         (SELECT count(*)::int FROM peo_workflow_template_tasks k WHERE k.template_id = t.id) AS "taskCount",
         (SELECT count(*)::int FROM peo_workflows w WHERE w.template_id = t.id AND w.deleted_at IS NULL) AS "usageCount",
         t.created_at AS "createdAt",
         t.updated_at AS "updatedAt"
    FROM peo_workflow_templates t`;

const TASK_SELECT = `
  SELECT k.id,
         k.template_id AS "templateId",
         k.position,
         k.name,
         k.description,
         k.task_type AS "taskType",
         k.is_required AS "isRequired",
         k.assignee_role AS "assigneeRole",
         k.due_anchor AS "dueAnchor",
         k.due_offset_days AS "dueOffsetDays",
         k.requires_review AS "requiresReview",
         k.depends_on_position AS "dependsOnPosition",
         k.estimated_minutes AS "estimatedMinutes",
         k.instructions,
         k.external_url AS "externalUrl",
         k.form_fields AS "formFields"
    FROM peo_workflow_template_tasks k`;

export class WorkflowTemplateRepository {
  async list(tx: SqlExecutor, workspaceId: string, kind: string, includeInactive: boolean): Promise<TemplateRow[]> {
    return tx.query<TemplateRow>(
      `${SELECT}
        WHERE t.workspace_id = $1 AND t.kind = $2 AND t.deleted_at IS NULL
          AND ($3::boolean OR t.is_active)
        ORDER BY t.is_default DESC, lower(t.name)`,
      [workspaceId, kind, includeInactive],
    );
  }

  async count(tx: SqlExecutor, workspaceId: string, kind: string): Promise<number> {
    // const rows = await tx.query<{ n: number }>(
    //   `SELECT count(*)::int AS n FROM peo_workflow_templates
    //     WHERE workspace_id = $1 AND kind = $2 AND deleted_at IS NULL`,
    //   [workspaceId, kind],
    // );
    return orm().count(PeoWorkflowTemplateRecord, {
      where: { workspaceId, kind, deletedAt: IsNull() },
    });
  }

  async find(tx: SqlExecutor, workspaceId: string, kind: string, id: string): Promise<TemplateRow | null> {
    const rows = await tx.query<TemplateRow>(
      `${SELECT} WHERE t.id = $1 AND t.workspace_id = $2 AND t.kind = $3 AND t.deleted_at IS NULL`,
      [id, workspaceId, kind],
    );
    return rows[0] ?? null;
  }

  async tasks(tx: SqlExecutor, templateId: string): Promise<TemplateTaskRow[]> {
    // return tx.query<TemplateTaskRow>(`${TASK_SELECT} WHERE k.template_id = $1 ORDER BY k.position`, [templateId]);
    const rows = await orm().find(PeoWorkflowTemplateTaskRecord, {
      where: { templateId },
      order: { position: 'ASC' },
    });
    return rows.map(
      (row) =>
        ({
          id: row.id,
          templateId: row.templateId,
          position: row.position,
          name: row.name,
          description: row.description,
          taskType: row.taskType,
          isRequired: row.isRequired,
          assigneeRole: row.assigneeRole,
          dueAnchor: row.dueAnchor,
          dueOffsetDays: row.dueOffsetDays,
          requiresReview: row.requiresReview,
          dependsOnPosition: row.dependsOnPosition,
          estimatedMinutes: row.estimatedMinutes,
          instructions: row.instructions,
          externalUrl: row.externalUrl,
          formFields: row.formFields,
        }) as TemplateTaskRow,
    );
  }

  async nameTaken(tx: SqlExecutor, workspaceId: string, kind: string, name: string, exceptId?: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM peo_workflow_templates
        WHERE workspace_id = $1 AND kind = $2 AND lower(name) = lower($3) AND deleted_at IS NULL
          AND ($4::uuid IS NULL OR id <> $4)
        LIMIT 1`,
      [workspaceId, kind, name, exceptId ?? null],
    );
    return rows.length > 0;
  }

  async clearDefault(tx: SqlExecutor, workspaceId: string, kind: string, exceptId?: string): Promise<void> {
    await tx.query(
      `UPDATE peo_workflow_templates SET is_default = false, updated_at = now()
        WHERE workspace_id = $1 AND kind = $2 AND is_default AND deleted_at IS NULL
          AND ($3::uuid IS NULL OR id <> $3)`,
      [workspaceId, kind, exceptId ?? null],
    );
  }

  async insert(
    tx: SqlExecutor,
    input: { id: string; workspaceId: string; kind: string; createdBy: string; values: TemplateWrite & { name: string } },
  ): Promise<void> {
    const v = input.values;
    await tx.query(
      `INSERT INTO peo_workflow_templates
         (id, workspace_id, kind, name, description, is_default, is_active, auto_assign,
          due_days, target_role, separation_type, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        input.id,
        input.workspaceId,
        input.kind,
        v.name,
        v.description ?? null,
        v.isDefault ?? false,
        v.isActive ?? true,
        v.autoAssign ?? false,
        v.dueDays ?? 30,
        v.targetRole ?? null,
        v.separationType ?? null,
        input.createdBy,
      ],
    );
  }

  async update(tx: SqlExecutor, workspaceId: string, id: string, values: TemplateWrite): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [id, workspaceId];
    for (const [field, column] of Object.entries(COLUMN_BY_FIELD) as [keyof TemplateWrite, string][]) {
      const value = values[field];
      if (value === undefined) continue;
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    }
    if (sets.length === 0) return;
    await tx.query(
      `UPDATE peo_workflow_templates SET ${sets.join(', ')}, updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      params,
    );
  }

  async replaceTasks(tx: SqlExecutor, templateId: string, tasks: readonly TemplateTaskInput[]): Promise<void> {
    await tx.query(`DELETE FROM peo_workflow_template_tasks WHERE template_id = $1`, [templateId]);
    let position = 0;
    for (const task of tasks) {
      position += 1;
      await tx.query(
        `INSERT INTO peo_workflow_template_tasks
           (id, template_id, position, name, description, task_type, is_required, assignee_role,
            due_anchor, due_offset_days, requires_review, depends_on_position, estimated_minutes,
            instructions, external_url, form_fields)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          randomUUID(),
          templateId,
          position,
          task.name,
          task.description ?? null,
          task.taskType,
          task.isRequired,
          task.assigneeRole,
          task.dueAnchor,
          task.dueOffsetDays ?? null,
          task.requiresReview,
          task.dependsOnPosition ?? null,
          task.estimatedMinutes ?? null,
          task.instructions ?? null,
          task.externalUrl ?? null,
          task.formFields && task.formFields.length > 0 ? JSON.stringify(task.formFields) : null,
        ],
      );
    }
  }

  async softDelete(tx: SqlExecutor, workspaceId: string, id: string): Promise<void> {
    await tx.query(
      `UPDATE peo_workflow_templates SET deleted_at = now(), is_active = false, is_default = false, updated_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [id, workspaceId],
    );
  }
}
