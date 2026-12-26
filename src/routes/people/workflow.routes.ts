import { Router } from 'express';

import type { PeopleDocumentController } from '../../controllers/people/people-document.controller.js';
import type { WorkflowTaskController } from '../../controllers/people/workflow-task.controller.js';
import type { WorkflowTemplateController } from '../../controllers/people/workflow-template.controller.js';
import type { WorkflowController } from '../../controllers/people/workflow.controller.js';
import type { WorkflowKind } from '../../dtos/people/workflow.schema.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import type { PeopleFileStore } from '../../services/people/file-store.js';
import { DOCUMENTS_SLUG, slugFor } from '../../services/people/workflow-common.js';

/**
 * Mounted under `/workspaces/:workspaceId/people` (see `PeopleRoutes`):
 *   /onboarding/...   /offboarding/...   (same engine, kind fixed per mount)
 *   /documents/...
 *
 * Reads are open to every member (READ) and narrowed in the service to
 * "yours / your reports / HR"; admin actions are gated at UPDATE+.
 */
export class WorkflowRoutes {
  readonly router: Router;

  constructor(
    private readonly templates: WorkflowTemplateController,
    private readonly workflows: WorkflowController,
    private readonly tasks: WorkflowTaskController,
    private readonly permit: RequirePermissionFactory,
    private readonly files: PeopleFileStore,
  ) {
    this.router = Router({ mergeParams: true });
    this.mount('onboarding');
    this.mount('offboarding');
  }

  private mount(kind: WorkflowKind): void {
    const slug = slugFor(kind);
    const read = this.permit.require(slug, AccessLevel.READ).handler;
    const update = this.permit.require(slug, AccessLevel.UPDATE).handler;
    const remove = this.permit.require(slug, AccessLevel.DELETE).handler;
    // Employees hold `people.my-<kind>` (self-service) rather than the HR module; the service limits them to
    // their own process and the tasks assigned to them.
    const self = this.permit.requireAny([slug, `people.my-${kind}`], AccessLevel.READ).handler;
    const base = `/${kind}`;
    const r = this.router;

    // Templates (HR)
    r.get(`${base}/templates`, update, this.templates.list(kind));
    r.post(`${base}/templates/seed-defaults`, update, this.templates.seedDefaults(kind));
    r.post(`${base}/templates`, update, this.templates.create(kind));
    r.get(`${base}/templates/:templateId`, update, this.templates.get(kind));
    r.patch(`${base}/templates/:templateId`, update, this.templates.update(kind));
    r.delete(`${base}/templates/:templateId`, remove, this.templates.remove(kind));

    // Processes
    r.get(`${base}/stats`, read, this.workflows.stats(kind));
    r.get(`${base}/mine`, self, this.workflows.mine(kind));
    r.get(`${base}/processes/export`, update, this.workflows.exportCsv(kind));
    r.get(`${base}/processes`, read, this.workflows.list(kind));
    r.post(`${base}/processes`, update, this.workflows.start(kind));
    r.get(`${base}/processes/:processId`, self, this.workflows.detail(kind));
    r.patch(`${base}/processes/:processId`, update, this.workflows.update(kind));
    r.delete(`${base}/processes/:processId`, remove, this.workflows.remove(kind));
    r.post(`${base}/processes/:processId/complete`, update, this.workflows.complete(kind));
    r.post(`${base}/processes/:processId/cancel`, update, this.workflows.cancel(kind));
    r.post(`${base}/processes/:processId/remind`, update, this.workflows.remind(kind));

    // Tasks: the assignee acts (READ + ownership check in the service), HR reviews
    r.get(`${base}/tasks/:taskId`, self, this.tasks.get(kind));
    r.post(`${base}/tasks/:taskId/start`, self, this.tasks.start(kind));
    r.post(`${base}/tasks/:taskId/submit`, self, this.tasks.submit(kind));
    r.post(`${base}/tasks/:taskId/comments`, self, this.tasks.comment(kind));
    r.post(`${base}/tasks/:taskId/files`, self, this.files.single, this.tasks.upload(kind));
    r.post(`${base}/tasks/:taskId/review`, update, this.tasks.review(kind));
    r.post(`${base}/tasks/:taskId/skip`, update, this.tasks.skip(kind));
    r.post(`${base}/tasks/:taskId/reassign`, update, this.tasks.reassign(kind));
  }
}

export class PeopleDocumentRoutes {
  readonly router: Router;

  constructor(
    controller: PeopleDocumentController,
    permit: RequirePermissionFactory,
    files: PeopleFileStore,
  ) {
    this.router = Router({ mergeParams: true });
    const read = permit.require(DOCUMENTS_SLUG, AccessLevel.READ).handler;
    const update = permit.require(DOCUMENTS_SLUG, AccessLevel.UPDATE).handler;

    this.router.get('/documents', read, controller.list);
    this.router.post('/documents', read, files.single, controller.create);
    this.router.get('/documents/:documentId', read, controller.get);
    this.router.patch('/documents/:documentId', read, controller.update);
    this.router.delete('/documents/:documentId', read, controller.remove);
    this.router.post('/documents/:documentId/versions', read, files.single, controller.addVersion);
    this.router.get('/documents/:documentId/download', read, controller.download);
    this.router.post('/documents/:documentId/review', update, controller.review);
  }
}
