import type { Router } from 'express';

import { PeopleDocumentController } from '../controllers/people/people-document.controller.js';
import { WorkflowTaskController } from '../controllers/people/workflow-task.controller.js';
import { WorkflowTemplateController } from '../controllers/people/workflow-template.controller.js';
import { WorkflowController } from '../controllers/people/workflow.controller.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { PeopleDocumentRoutes, WorkflowRoutes } from '../routes/people/workflow.routes.js';
import { DocumentService } from '../services/people/document.service.js';
import { PeopleFileStore } from '../services/people/file-store.js';
import type { EmployeeExitService } from '../services/people/employee-exit.js';
import type { PeopleAccess } from '../services/people/people-access.js';
import { peopleAssetReturnHooks } from '../services/people/people-asset-hooks.js';
import { workflowHooks } from '../services/people/workflow-hooks.js';
import type { PeopleNotifier } from '../services/people/people-notifier.js';
import { WorkflowProgress } from '../services/people/workflow-progress.js';
import { WorkflowReminderService } from '../services/people/workflow-reminder.service.js';
import { WorkflowTaskService } from '../services/people/workflow-task.service.js';
import { WorkflowTemplateService } from '../services/people/workflow-template.service.js';
import { WorkflowService } from '../services/people/workflow.service.js';
import { WorkflowRepository } from '../repositories/people/workflow.repository.js';
import { WorkflowTaskRepository } from '../repositories/people/workflow-task.repository.js';

export type WorkflowModule = {
  readonly routers: Router[];
  /** For the future scheduler: `reminders.sendDueReminders(workspaceId)` once a day. */
  readonly reminders: WorkflowReminderService;
  /** For employee creation: `workflows.autoStartOnboarding(actor, workspaceId, employeeId)`. */
  readonly workflows: WorkflowService;
  /** For modules that satisfy workflow tasks (policies, learning, exit interviews, settlements). */
  readonly tasks: WorkflowTaskService;
};

/** Onboarding + offboarding workflows and employee documents (one engine, see hr-port-plan §2.4). */
export function createWorkflowModule(deps: {
  sql: UnitOfWork;
  permit: RequirePermissionFactory;
  access: PeopleAccess;
  notifier: PeopleNotifier;
  files: PeopleFileStore;
  exit: EmployeeExitService;
}): WorkflowModule {
  const files = deps.files;
  workflowHooks.register(peopleAssetReturnHooks());
  const progress = new WorkflowProgress(new WorkflowRepository(), new WorkflowTaskRepository());
  const workflows = new WorkflowService(deps.sql, deps.access, deps.notifier, progress, deps.exit);
  const documents = new DocumentService(deps.sql, deps.access, deps.notifier, files);
  const taskService = new WorkflowTaskService(deps.sql, deps.access, deps.notifier, progress, workflows);

  const routers = [
    new WorkflowRoutes(
      new WorkflowTemplateController(new WorkflowTemplateService(deps.sql, deps.access)),
      new WorkflowController(workflows),
      new WorkflowTaskController(taskService, documents),
      deps.permit,
      files,
    ).router,
    new PeopleDocumentRoutes(new PeopleDocumentController(documents), deps.permit, files).router,
  ];

  return { routers, reminders: new WorkflowReminderService(deps.sql, deps.notifier), workflows, tasks: taskService };
}
