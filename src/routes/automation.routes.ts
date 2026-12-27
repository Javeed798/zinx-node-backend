import { Router } from 'express';

import type { AutomationController } from '../controllers/automation.controller.js';
import type { AutomationOpsController } from '../controllers/automation-ops.controller.js';
import type { AutomationScaleController } from '../controllers/automation-scale.controller.js';
import type { AutomationPlatformController } from '../controllers/automation-platform.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import type { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';

/** Automations under `/api/v1/workspaces/:workspaceId/automations`. */
export class AutomationRoutes {
  readonly router: Router;

  constructor(
    controller: AutomationController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
    workspaceProduct: RequireWorkspaceProductFactory,
    platform?: AutomationPlatformController,
    ops?: AutomationOpsController,
    scale?: AutomationScaleController,
  ) {
    this.router = Router({ mergeParams: true });
    this.router.post('/hooks/:token', controller.invokeWebhook);
    this.router.get('/forms/:token', controller.getPublicForm);
    this.router.post('/forms/:token', controller.submitForm);
    this.router.get('/approval-links/:token', controller.approvalLinkDecision);
    this.router.post('/telegram/:credentialId/webhook', controller.telegramApprovalWebhook);
    if (ops) {
      this.router.post('/api/:workflowId/invoke', ops.invokeApi);
      this.router.post('/mcp', ops.mcp);
      this.router.post('/mcp/:token', ops.mcp);
    }
    if (scale) {
      this.router.post('/callbacks/:token', scale.callback);
    }

    this.router.use(requireAuth.handler);
    this.router.use(workspaceProduct.require('aut').handler);

    const workflowsRead = permit.require('automations.workflows', AccessLevel.READ).handler;
    const workflowsWrite = permit.require('automations.workflows', AccessLevel.WRITE).handler;
    const workflowsUpdate = permit.require('automations.workflows', AccessLevel.UPDATE).handler;
    const executionsRead = permit.require('automations.executions', AccessLevel.READ).handler;
    const nodesRead = permit.require('automations.nodes', AccessLevel.READ).handler;
    const executionsUpdate = permit.require('automations.executions', AccessLevel.UPDATE).handler;

    this.router.get('/dashboard', executionsRead, controller.dashboard);
    this.router.get('/workflows/filtered', workflowsRead, controller.listWorkflowsFiltered);
    this.router.post('/workflows/bulk', workflowsUpdate, controller.bulkWorkflowAction);

    this.router.get('/workflows', workflowsRead, controller.listWorkflows);
    this.router.post('/workflows', workflowsWrite, controller.createWorkflow);
    this.router.get('/workflows/:workflowId', workflowsRead, controller.getWorkflow);
    this.router.patch('/workflows/:workflowId', workflowsUpdate, controller.updateWorkflow);
    this.router.delete('/workflows/:workflowId', workflowsUpdate, controller.deleteWorkflow);
    this.router.post('/workflows/:workflowId/execute', workflowsUpdate, controller.executeWorkflow);
    this.router.post('/workflows/:workflowId/duplicate', workflowsWrite, controller.duplicateWorkflow);

    if (platform) {
      this.router.get('/executions/search', executionsRead, platform.searchExecutions);
      this.router.post('/executions/bulk', executionsUpdate, platform.bulkExecutions);
      this.router.post('/executions/prune', executionsUpdate, platform.pruneExecutions);
      this.router.get('/insights', executionsRead, platform.insights);
      this.router.get('/endpoints', workflowsRead, platform.endpoints);
      this.router.get('/apps', workflowsRead, platform.apps);
      this.router.get('/audit', workflowsRead, platform.listAudit);
      this.router.get('/variables', workflowsRead, platform.listVariables);
      this.router.post('/variables', workflowsWrite, platform.createVariable);
      this.router.patch('/variables/:variableId', workflowsUpdate, platform.updateVariable);
      this.router.delete('/variables/:variableId', workflowsUpdate, platform.deleteVariable);
      this.router.get('/storage', workflowsRead, platform.listStorage);
      this.router.put('/storage', workflowsUpdate, platform.setStorage);
      this.router.delete('/storage', workflowsUpdate, platform.deleteStorage);
      this.router.get('/workflows/:workflowId/export', workflowsRead, platform.exportWorkflow);
      this.router.post('/workflows/import', workflowsWrite, platform.importWorkflow);
    }

    this.router.get('/executions', executionsRead, controller.listExecutions);
    this.router.get('/executions/:executionId', executionsRead, controller.getExecution);
    this.router.post('/executions/:executionId/retry', executionsUpdate, controller.retryExecution);
    this.router.get('/approvals', executionsRead, controller.listApprovals);
    this.router.post('/executions/:executionId/decision', executionsUpdate, controller.decideApproval);

    const credentialsRead = permit.require('automations.credentials', AccessLevel.READ).handler;
    const credentialsWrite = permit.require('automations.credentials', AccessLevel.WRITE).handler;
    const credentialsUpdate = permit.require('automations.credentials', AccessLevel.UPDATE).handler;

    this.router.get('/credentials', credentialsRead, controller.listCredentials);
    this.router.post('/credentials', credentialsWrite, controller.createCredential);
    this.router.patch('/credentials/:credentialId', credentialsUpdate, controller.updateCredential);
    this.router.delete('/credentials/:credentialId', credentialsUpdate, controller.deleteCredential);
    this.router.post('/credentials/:credentialId/test', credentialsRead, controller.testCredential);

    this.router.get('/nodes/catalog', nodesRead, controller.nodeCatalog);
    this.router.get('/app-events', nodesRead, controller.appEventCatalog);
    this.router.get('/usage', executionsRead, controller.usage);
    this.router.get('/templates', workflowsRead, controller.templates);
    this.router.post('/copilot/draft', workflowsWrite, controller.copilotDraft);
    this.router.post('/schedule/preview', workflowsRead, controller.schedulePreview);

    this.router.get('/data-tables', workflowsRead, controller.listDataTables);
    this.router.post('/data-tables', workflowsWrite, controller.createDataTable);
    this.router.patch('/data-tables/:tableId', workflowsUpdate, controller.renameDataTable);
    this.router.delete('/data-tables/:tableId', workflowsUpdate, controller.deleteDataTable);
    this.router.get('/data-tables/:tableId/rows', workflowsRead, controller.listDataTableRows);
    this.router.post('/data-tables/:tableId/rows', workflowsWrite, controller.insertDataTableRow);
    this.router.patch('/data-tables/:tableId/rows/:rowId', workflowsUpdate, controller.updateDataTableRow);
    this.router.delete('/data-tables/:tableId/rows/:rowId', workflowsUpdate, controller.deleteDataTableRow);

    // Phase 1: Folders
    this.router.get('/folders', workflowsRead, controller.listFolders);
    this.router.post('/folders', workflowsWrite, controller.createFolder);
    this.router.patch('/folders/:folderId', workflowsUpdate, controller.updateFolder);
    this.router.delete('/folders/:folderId', workflowsUpdate, controller.deleteFolder);

    // Phase 1: Tags
    this.router.get('/tags', workflowsRead, controller.listTags);
    this.router.post('/tags', workflowsWrite, controller.createTag);
    this.router.patch('/tags/:tagId', workflowsUpdate, controller.updateTag);
    this.router.delete('/tags/:tagId', workflowsUpdate, controller.deleteTag);
    this.router.post('/workflows/:workflowId/tags/:tagId', workflowsUpdate, controller.addTagToWorkflow);
    this.router.delete('/workflows/:workflowId/tags/:tagId', workflowsUpdate, controller.removeTagFromWorkflow);

    // Phase 1: Versions
    this.router.get('/workflows/:workflowId/versions', workflowsRead, controller.listVersions);
    this.router.post('/workflows/:workflowId/versions', workflowsUpdate, controller.publishVersion);
    this.router.get('/workflows/:workflowId/versions/:versionId', workflowsRead, controller.getVersion);
    this.router.post('/workflows/:workflowId/versions/:versionId/restore', workflowsUpdate, controller.restoreVersion);

    if (ops) {
      this.router.get('/ops', workflowsRead, ops.settings);
      this.router.put('/ops', workflowsUpdate, ops.saveSettings);
      this.router.get('/environments', workflowsRead, ops.environments);
      this.router.post('/environments/promote', workflowsUpdate, ops.promote);
      this.router.post('/environments/:environmentId/workflows/:workflowId/rollback', workflowsUpdate, ops.rollback);
      this.router.get('/workflows/:workflowId/guard', workflowsRead, ops.getGuard);
      this.router.put('/workflows/:workflowId/guard', workflowsUpdate, ops.saveGuard);
      this.router.get('/dead-letters', executionsRead, ops.deadLetters);
      this.router.post('/dead-letters/:deadLetterId/dismiss', executionsUpdate, ops.dismissDeadLetter);
      this.router.post('/dead-letters/:deadLetterId/replay', executionsUpdate, ops.replayDeadLetter);
      this.router.post('/executions/:executionId/replay', executionsUpdate, ops.replayExecution);
      this.router.get('/alerts', workflowsRead, ops.alerts);
      this.router.post('/alerts', workflowsWrite, ops.createAlert);
      this.router.patch('/alerts/:policyId', workflowsUpdate, ops.updateAlert);
      this.router.delete('/alerts/:policyId', workflowsUpdate, ops.deleteAlert);
      this.router.get('/snippets', workflowsRead, ops.snippets);
      this.router.post('/snippets', workflowsWrite, ops.createSnippet);
      this.router.patch('/snippets/:snippetId', workflowsUpdate, ops.updateSnippet);
      this.router.delete('/snippets/:snippetId', workflowsUpdate, ops.deleteSnippet);
      this.router.get('/connectors', workflowsRead, ops.connectors);
      this.router.post('/connectors', workflowsWrite, ops.createConnector);
      this.router.patch('/connectors/:connectorId', workflowsUpdate, ops.updateConnector);
      this.router.delete('/connectors/:connectorId', workflowsUpdate, ops.deleteConnector);
      this.router.post('/connectors/:connectorId/test', workflowsRead, ops.testConnector);
      this.router.get('/workflows/:workflowId/pins', workflowsRead, ops.pins);
      this.router.put('/workflows/:workflowId/pins', workflowsUpdate, ops.savePin);
      this.router.delete('/workflows/:workflowId/pins/:nodeId', workflowsUpdate, ops.deletePin);
      this.router.get('/workflows/:workflowId/comments', workflowsRead, ops.comments);
      this.router.post('/workflows/:workflowId/comments', workflowsWrite, ops.addComment);
      this.router.get('/api-keys', workflowsRead, ops.apiKeys);
      this.router.post('/api-keys', workflowsWrite, ops.createApiKey);
      this.router.delete('/api-keys/:keyId', workflowsUpdate, ops.revokeApiKey);
      this.router.get('/publish-requests', workflowsRead, ops.publishRequests);
      this.router.post('/workflows/:workflowId/publish-requests', workflowsUpdate, ops.requestPublish);
      this.router.post('/publish-requests/:requestId/decision', workflowsUpdate, ops.decidePublish);
      this.router.get('/map', workflowsRead, ops.map);
    }

    if (scale) {
      this.router.get('/workflows/:workflowId/evaluations', workflowsRead, scale.datasets);
      this.router.post('/workflows/:workflowId/evaluations', workflowsWrite, scale.createDataset);
      this.router.delete('/evaluations/:datasetId', workflowsUpdate, scale.deleteDataset);
      this.router.post('/evaluations/:datasetId/cases', workflowsWrite, scale.addCase);
      this.router.delete('/evaluations/:datasetId/cases/:caseId', workflowsUpdate, scale.deleteCase);
      this.router.post('/evaluations/:datasetId/run', workflowsUpdate, scale.runDataset);
      this.router.get('/queue', executionsRead, scale.jobs);
      this.router.post('/queue/drain', executionsUpdate, scale.drain);
    }
  }
}
