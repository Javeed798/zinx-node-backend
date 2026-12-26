import { randomUUID } from 'node:crypto';

import type {
  CompleteWorkflowBody,
  ListWorkflowsQuery,
  StartWorkflowBody,
  UpdateWorkflowBody,
  WorkflowKind,
} from '../../dtos/people/workflow.schema.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { DomainError } from '../../errors/domain-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import { pageOf, type PageQuery } from '../../http/page.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { DocumentRepository } from '../../repositories/people/document.repository.js';
import { WorkflowTemplateRepository } from '../../repositories/people/workflow-template.repository.js';
import { WorkflowRepository, type WorkflowRow } from '../../repositories/people/workflow.repository.js';
import { WorkflowTaskRepository } from '../../repositories/people/workflow-task.repository.js';
import type { Actor } from '../../types/actor.js';
import type { PeopleAccess, PeopleScope } from './people-access.js';
import type { PeopleNotifier } from './people-notifier.js';
import {
  addDays,
  canActOnTask,
  canViewWorkflow,
  csvCell,
  detailUrl,
  kindLabel,
  mineUrl,
  redactTask,
  slugFor,
  todayIso,
} from './workflow-common.js';
import type { EmployeeExitService } from './employee-exit.js';
import { workflowHooks } from './workflow-hooks.js';
import { seedDefaultTemplates } from './workflow-template.service.js';
import type { WorkflowProgress } from './workflow-progress.js';
import { DEFAULT_EMPLOYEE_TEMP_PASSWORD } from '../../constants/employee-provisioning.js';

const OPEN = ['pending', 'in_progress', 'overdue'];

export type OnboardingStart = { workflowId: string | null; reason: string | null };

export class WorkflowService {
  private readonly workflows = new WorkflowRepository();
  private readonly tasks = new WorkflowTaskRepository();
  private readonly templates = new WorkflowTemplateRepository();
  private readonly documents = new DocumentRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: PeopleAccess,
    private readonly notifier: PeopleNotifier,
    private readonly progress: WorkflowProgress,
    private readonly exit: EmployeeExitService,
  ) {}

  // --- Start ---------------------------------------------------------------

  async start(actor: Actor, workspaceId: string, kind: WorkflowKind, input: StartWorkflowBody) {
    const id = await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope, `Only HR can start ${kind}`);
      return this.startInTx(tx, scope, actor, kind, input);
    });
    return this.detail(actor, workspaceId, kind, id);
  }

  /**
   * Starts the workspace's default onboarding for a new joiner (seeding the starter templates
   * the first time). Never throws: the hire itself must not fail because onboarding could not
   * start, so the outcome is reported for the caller to show.
   */
  async autoStartOnboarding(actor: Actor, workspaceId: string, employeeId: string): Promise<OnboardingStart> {
    try {
      return await this.sql.run(async (tx) => {
        const scope = await this.access.scope(tx, actor, workspaceId, slugFor('onboarding'));
        if (await this.workflows.hasOpen(tx, employeeId, 'onboarding')) {
          return { workflowId: null, reason: 'An onboarding process is already running' };
        }
        let templateId = await this.workflows.defaultTemplateId(tx, workspaceId, 'onboarding');
        if (templateId === null) {
          await seedDefaultTemplates(tx, this.templates, workspaceId, 'onboarding', actor.userId);
          templateId = await this.workflows.defaultTemplateId(tx, workspaceId, 'onboarding');
        }
        if (templateId === null) return { workflowId: null, reason: 'No active onboarding template' };
        return { workflowId: await this.startInTx(tx, scope, actor, 'onboarding', { employeeId, templateId }), reason: null };
      });
    } catch (error) {
      return { workflowId: null, reason: error instanceof Error ? error.message : 'Onboarding could not be started' };
    }
  }

  async hasOpenProcess(tx: SqlExecutor, employeeId: string, kind: WorkflowKind): Promise<boolean> {
    return this.workflows.hasOpen(tx, employeeId, kind);
  }

  private async startInTx(
    tx: SqlExecutor,
    scope: PeopleScope,
    actor: Actor,
    kind: WorkflowKind,
    input: StartWorkflowBody,
  ): Promise<string> {
    const workspaceId = scope.workspaceId;
    const employee = await this.workflows.employee(tx, workspaceId, input.employeeId);
    if (employee === null) throw new NotFoundError('Employee', input.employeeId);
    const template = await this.templates.find(tx, workspaceId, kind, input.templateId);
    if (template === null || !template.isActive) throw new NotFoundError('Template', input.templateId);
    const templateTasks = await this.templates.tasks(tx, template.id);
    if (templateTasks.length === 0) throw new DomainError('TEMPLATE_EMPTY', 'That template has no tasks');
    if (kind === 'offboarding' && employee.status === 'terminated') {
      throw new ConflictError('EMPLOYEE_ALREADY_LEFT', 'This employee is already marked as terminated');
    }
    if (await this.workflows.hasOpen(tx, employee.id, kind)) {
      throw new ConflictError('WORKFLOW_ALREADY_ACTIVE', `${employee.name} already has an active ${kind} process`);
    }

    const startDate = input.startDate ?? todayIso();
    const dueDate = addDays(startDate, input.dueDays ?? template.dueDays);
    const lastWorkingDay = kind === 'offboarding' ? (input.lastWorkingDay ?? employee.leaveDate) : null;
    if (kind === 'offboarding' && lastWorkingDay && lastWorkingDay < employee.joinDate) {
      throw new ValidationError({ lastWorkingDay: 'Last working day is before the join date' });
    }

    const workflowId = randomUUID();
    await this.workflows.insert(tx, {
      id: workflowId,
      organizationId: scope.organizationId,
      workspaceId,
      kind,
      employeeId: employee.id,
      templateId: template.id,
      templateName: template.name,
      startDate,
      dueDate,
      separationType: kind === 'offboarding' ? (input.separationType ?? template.separationType ?? 'voluntary') : null,
      separationReason: kind === 'offboarding' ? (input.separationReason ?? null) : null,
      lastWorkingDay,
      notes: input.notes ?? null,
      startedBy: actor.userId,
    });

    const idByPosition = new Map<number, string>();
    for (const spec of templateTasks) {
      const taskId = randomUUID();
      idByPosition.set(spec.position, taskId);
      const anchor =
        spec.dueAnchor === 'join_date' ? employee.joinDate : spec.dueAnchor === 'last_working_day' ? (lastWorkingDay ?? dueDate) : startDate;
      await this.tasks.insert(tx, {
        id: taskId,
        workflowId,
        templateTaskId: spec.id,
        position: spec.position,
        name: spec.name,
        description: spec.description,
        taskType: spec.taskType,
        isRequired: spec.isRequired,
        assigneeRole: spec.assigneeRole,
        requiresReview: spec.requiresReview,
        dueDate: spec.dueOffsetDays === null ? null : addDays(anchor, spec.dueOffsetDays),
        estimatedMinutes: spec.estimatedMinutes,
        instructions: spec.instructions,
        externalUrl: spec.externalUrl,
        formFields: spec.formFields,
        dependsOnTaskId: spec.dependsOnPosition === null ? null : (idByPosition.get(spec.dependsOnPosition) ?? null),
      });
      if (spec.taskType === 'document_upload') {
        await this.documents.insert(tx, {
          id: randomUUID(),
          organizationId: scope.organizationId,
          workspaceId,
          employeeId: employee.id,
          workflowId,
          workflowTaskId: taskId,
          name: spec.name,
          category: guessCategory(spec.name),
          description: spec.description,
          isRequired: spec.isRequired,
          expiresAt: null,
          createdBy: actor.userId,
        });
      }
    }
    await this.progress.recompute(tx, workspaceId, kind, workflowId, actor.userId);
    await workflowHooks.afterStart(tx, {
      workspaceId, organizationId: scope.organizationId, kind, workflowId, employeeId: employee.id, actorUserId: actor.userId,
    });

    const label = kindLabel(kind);
    const due = dueDate;
    if (employee.userId) {
      await this.notifier.notify(tx, {
        userId: employee.userId,
        workspaceId,
        kind: `${kind}.started`,
        title: `${label} started`,
        body: `${template.name} has been assigned to you. Please complete your tasks by ${due}.`,
        actionUrl: mineUrl(scope.organizationId, workspaceId, kind),
        metadata: { workflowId },
        actorId: actor.userId,
      });
    }
    if (employee.managerUserId && templateTasks.some((task) => task.assigneeRole === 'manager')) {
      await this.notifier.notify(tx, {
        userId: employee.managerUserId,
        workspaceId,
        kind: `${kind}.manager_tasks`,
        title: `${label} tasks for ${employee.name}`,
        body: `You have tasks to complete in ${employee.name}'s ${kind}.`,
        actionUrl: detailUrl(scope.organizationId, workspaceId, kind, workflowId),
        metadata: { workflowId },
        actorId: actor.userId,
      });
    }
    return workflowId;
  }

  // --- Read ----------------------------------------------------------------

  async list(actor: Actor, workspaceId: string, kind: WorkflowKind, query: ListWorkflowsQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      if (!scope.isHr && scope.selfEmployeeId === null) return pageOf([], 0, page);
      const found = await this.workflows.list(
        tx,
        workspaceId,
        kind,
        scope.isHr ? query : { ...query, managerEmployeeId: scope.selfEmployeeId ?? undefined },
        page,
      );
      return pageOf(found.items.map(publicRow), found.total, page);
    });
  }

  async stats(actor: Actor, workspaceId: string, kind: WorkflowKind) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      if (!scope.isHr && scope.selfEmployeeId === null) return { active: 0, completed: 0, overdue: 0, avgProgress: 0 };
      return this.workflows.stats(tx, workspaceId, kind, scope.isHr ? undefined : (scope.selfEmployeeId ?? undefined));
    });
  }

  async detail(actor: Actor, workspaceId: string, kind: WorkflowKind, id: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      const row = await this.workflows.find(tx, workspaceId, kind, id);
      if (row === null) throw new NotFoundError('Process', id);
      const explicit = await this.hasExplicitTask(tx, scope, id);
      if (!canViewWorkflow(scope, row) && !explicit) throw new NotFoundError('Process', id);
      return this.compose(tx, scope, row);
    });
  }

  /** The caller's own current process (null when HR has not started one). */
  async mine(actor: Actor, workspaceId: string, kind: WorkflowKind) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      const self = this.access.requireSelf(scope);
      const row = await this.workflows.findForEmployee(tx, workspaceId, kind, self);
      return { process: row === null ? null : await this.compose(tx, scope, row) };
    });
  }

  // --- HR actions ----------------------------------------------------------

  async update(actor: Actor, workspaceId: string, kind: WorkflowKind, id: string, input: UpdateWorkflowBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      const row = await this.requireWorkflow(tx, workspaceId, kind, id);
      if (!OPEN.includes(row.status) && row.status !== 'completed') {
        throw new ConflictError('WORKFLOW_CLOSED', 'This process was cancelled');
      }
      if (input.dueDate !== undefined && input.dueDate < row.startDate) {
        throw new ValidationError({ dueDate: 'Due date is before the start date' });
      }
      await this.workflows.update(tx, id, {
        notes: input.notes,
        dueDate: input.dueDate,
        separationType: kind === 'offboarding' ? input.separationType : undefined,
        separationReason: kind === 'offboarding' ? input.separationReason : undefined,
        lastWorkingDay: kind === 'offboarding' ? input.lastWorkingDay : undefined,
      });
      await this.progress.recompute(tx, workspaceId, kind, id, actor.userId);
    });
    return this.detail(actor, workspaceId, kind, id);
  }

  /**
   * HR force-completes a process (all open tasks are marked completed, as in `entire`).
   * For offboarding it can also mark the employee as having left.
   */
  async complete(actor: Actor, workspaceId: string, kind: WorkflowKind, id: string, input: CompleteWorkflowBody) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      const row = await this.requireWorkflow(tx, workspaceId, kind, id);
      if (row.status === 'cancelled') throw new ConflictError('WORKFLOW_CLOSED', 'This process was cancelled');
      if (input.applyToEmployee === true && kind !== 'offboarding') {
        throw new ValidationError({ applyToEmployee: 'Only offboarding can mark an employee as left' });
      }
      const wasCompleted = row.status === 'completed';
      if (!wasCompleted) {
        await workflowHooks.beforeComplete(tx, {
          workspaceId, organizationId: scope.organizationId, kind, workflowId: id, employeeId: row.employeeId, actorUserId: actor.userId,
        });
        await this.tasks.completeOpen(tx, id);
        await this.progress.recompute(tx, workspaceId, kind, id, actor.userId);
      }
      if (input.applyToEmployee === true) {
        const employee = await this.workflows.employee(tx, workspaceId, row.employeeId);
        if (employee === null) throw new NotFoundError('Employee', row.employeeId);
        const leaveDate = input.leaveDate ?? row.lastWorkingDay ?? todayIso();
        if (leaveDate < employee.joinDate) throw new ValidationError({ leaveDate: 'Leave date is before the join date' });
        await this.exit.schedule(tx, {
          workspaceId,
          workflowId: id,
          employeeId: row.employeeId,
          leaveDate,
          status: input.employeeStatus ?? 'terminated',
          actorUserId: actor.userId,
        });
      }
      if (!wasCompleted) await this.announceCompleted(tx, scope, kind, row, actor.userId, { applyExit: false });
    });
    return this.detail(actor, workspaceId, kind, id);
  }

  async cancel(actor: Actor, workspaceId: string, kind: WorkflowKind, id: string) {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      const row = await this.requireWorkflow(tx, workspaceId, kind, id);
      if (!OPEN.includes(row.status)) throw new ConflictError('WORKFLOW_CLOSED', 'Only an open process can be cancelled');
      await this.workflows.setStatus(tx, id, 'cancelled');
      await this.exit.unschedule(tx, id);
      await workflowHooks.afterCancel(tx, {
        workspaceId, organizationId: scope.organizationId, kind, workflowId: id, employeeId: row.employeeId, actorUserId: actor.userId,
      });
      if (row.employeeUserId) {
        await this.notifier.notify(tx, {
          userId: row.employeeUserId,
          workspaceId,
          kind: `${kind}.cancelled`,
          title: `${kindLabel(kind)} cancelled`,
          body: `Your ${row.templateName} process has been cancelled by HR.`,
          actorId: actor.userId,
        });
      }
    });
    return this.detail(actor, workspaceId, kind, id);
  }

  async remove(actor: Actor, workspaceId: string, kind: WorkflowKind, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      const row = await this.requireWorkflow(tx, workspaceId, kind, id);
      await this.workflows.softDelete(tx, id);
      if (row.employeeUserId) {
        await this.notifier.notify(tx, {
          userId: row.employeeUserId,
          workspaceId,
          kind: `${kind}.removed`,
          title: `${kindLabel(kind)} removed`,
          body: `Your ${row.templateName} assignment has been removed by HR.`,
          actorId: actor.userId,
        });
      }
    });
  }

  /** HR nudge: tells everyone who still owes a task on this process. */
  async remind(actor: Actor, workspaceId: string, kind: WorkflowKind, id: string, message: string | null | undefined) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      const row = await this.requireWorkflow(tx, workspaceId, kind, id);
      if (!OPEN.includes(row.status)) throw new ConflictError('WORKFLOW_CLOSED', 'This process is not open');
      const open = (await this.tasks.listByWorkflow(tx, id)).filter((task) =>
        ['pending', 'in_progress', 'rejected'].includes(task.status),
      );
      const recipients = new Set<string>();
      const hr = await this.notifier.hrRecipients(tx, workspaceId, slugFor(kind));
      for (const task of open) {
        if (task.assigneeUserId) recipients.add(task.assigneeUserId);
        else if (task.assigneeRole === 'employee' && row.employeeUserId) recipients.add(row.employeeUserId);
        else if (task.assigneeRole === 'manager' && row.managerUserId) recipients.add(row.managerUserId);
        else if (task.assigneeRole !== 'employee' && task.assigneeRole !== 'manager') hr.forEach((user) => recipients.add(user));
      }
      await this.notifier.notifyMany(tx, [...recipients], {
        workspaceId,
        kind: `${kind}.reminder`,
        title: `${kindLabel(kind)} reminder`,
        body: message ?? `${row.employeeName}'s ${kind} has ${open.length} open task${open.length === 1 ? '' : 's'}. Due ${row.dueDate}.`,
        actionUrl: detailUrl(scope.organizationId, workspaceId, kind, id),
        metadata: { workflowId: id },
        actorId: actor.userId,
      });
      return { notified: recipients.size, openTasks: open.length };
    });
  }

  async exportCsv(actor: Actor, workspaceId: string, kind: WorkflowKind, query: ListWorkflowsQuery): Promise<string> {
    return this.sql.read(async (tx) => {
      const scope = await this.access.scope(tx, actor, workspaceId, slugFor(kind));
      this.access.requireHr(scope);
      const rows = await this.workflows.all(tx, workspaceId, kind, query);
      const header = [
        'Process ID', 'Employee', 'Email', 'Job title', 'Department', 'Manager', 'Template', 'Status', 'Progress %',
        'Tasks', 'Tasks done', 'Start date', 'Due date', 'Completed', 'Separation type', 'Last working day',
      ];
      const lines = rows.map((row) =>
        [
          row.id, row.employeeName, row.employeeEmail, row.employeeJobTitle, row.departmentName, row.managerName,
          row.templateName, row.status, row.progress, row.totalTasks, row.doneTasks, row.startDate, row.dueDate,
          row.completedAt, row.separationType, row.lastWorkingDay,
        ]
          .map(csvCell)
          .join(','),
      );
      return [header.join(','), ...lines].join('\r\n');
    });
  }

  // --- internals -----------------------------------------------------------

  private async requireWorkflow(tx: SqlExecutor, workspaceId: string, kind: string, id: string): Promise<WorkflowRow> {
    const row = await this.workflows.find(tx, workspaceId, kind, id);
    if (row === null) throw new NotFoundError('Process', id);
    return row;
  }

  private async hasExplicitTask(tx: SqlExecutor, scope: PeopleScope, workflowId: string): Promise<boolean> {
    if (scope.selfEmployeeId === null) return false;
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM peo_workflow_tasks WHERE workflow_id = $1 AND assignee_employee_id = $2 LIMIT 1`,
      [workflowId, scope.selfEmployeeId],
    );
    return rows.length > 0;
  }

  private async compose(tx: SqlExecutor, scope: PeopleScope, row: WorkflowRow) {
    const tasks = await this.tasks.listByWorkflow(tx, row.id);
    const documents = await this.documents.forWorkflow(tx, row.id);
    const isOpen = OPEN.includes(row.status);
    return {
      ...publicRow(row),
      canManage: scope.isHr,
      tasks: tasks.map((task) => ({
        ...redactTask(scope, row.employeeId, task),
        canAct:
          isOpen &&
          !task.blocked &&
          ['pending', 'in_progress', 'rejected'].includes(task.status) &&
          canActOnTask(scope, { ...task, employeeId: row.employeeId, managerEmployeeId: row.managerEmployeeId }),
        canReview: scope.isHr && task.status === 'submitted',
      })),
      documents,
    };
  }

  /** Shared with the task service: tell the employee and HR that a process finished. */
  async announceCompleted(
    tx: SqlExecutor,
    scope: { organizationId: string; workspaceId: string },
    kind: WorkflowKind,
    row: Pick<WorkflowRow, 'id' | 'employeeId' | 'employeeName' | 'employeeUserId' | 'templateName'>,
    actorId: string,
    options: { applyExit?: boolean } = {},
  ): Promise<void> {
    const label = kindLabel(kind);
    if (kind === 'onboarding') {
      await this.workflows.markEmployeeActive(tx, scope.workspaceId, row.employeeId);
    }
    if (kind === 'offboarding' && options.applyExit !== false) {
      const [plan] = await tx.query<{ lastWorkingDay: string | null; exitStatus: string | null }>(
        `SELECT to_char(last_working_day, 'YYYY-MM-DD') AS "lastWorkingDay", exit_status AS "exitStatus"
           FROM peo_workflows WHERE id = $1`,
        [row.id],
      );
      if (plan && plan.exitStatus === null) {
        await this.exit.schedule(tx, {
          workspaceId: scope.workspaceId,
          workflowId: row.id,
          employeeId: row.employeeId,
          leaveDate: plan.lastWorkingDay ?? todayIso(),
          status: 'terminated',
          actorUserId: actorId,
        });
      }
    }
    if (row.employeeUserId) {
      await this.notifier.notify(tx, {
        userId: row.employeeUserId,
        workspaceId: scope.workspaceId,
        kind: `${kind}.completed`,
        title: `${label} completed`,
        body:
          kind === 'onboarding'
            ? `Your "${row.templateName}" onboarding is complete. You can sign in with your work email; you will be asked to set a new password on first login.`
            : `Your "${row.templateName}" offboarding is complete.`,
        actionUrl: mineUrl(scope.organizationId, scope.workspaceId, kind),
        actorId,
      });
    }
    const hrBody =
      kind === 'onboarding'
        ? `${row.employeeName} has completed "${row.templateName}". Share sign-in credentials: work email and temporary password ${DEFAULT_EMPLOYEE_TEMP_PASSWORD} (they must change it on first login).`
        : `${row.employeeName} has completed "${row.templateName}".`;
    await this.notifier.notifyMany(tx, await this.notifier.hrRecipients(tx, scope.workspaceId, slugFor(kind)), {
      workspaceId: scope.workspaceId,
      kind: `${kind}.completed`,
      title: `${label} completed`,
      body: hrBody,
      actionUrl: detailUrl(scope.organizationId, scope.workspaceId, kind, row.id),
      actorId,
    });
  }
}

/** Rows go to the client without internal user ids. */
function publicRow(row: WorkflowRow) {
  const { employeeUserId: _u, managerUserId: _m, startedBy: _s, ...rest } = row;
  void _u;
  void _m;
  void _s;
  return rest;
}

function guessCategory(name: string): string {
  const lower = name.toLowerCase();
  if (/\bid\b|passport|identity|identification/.test(lower)) return 'identification';
  if (/contract|agreement|nda|confidential/.test(lower)) return 'contract';
  if (/tax/.test(lower)) return 'tax';
  if (/bank|payment/.test(lower)) return 'banking';
  return 'other';
}