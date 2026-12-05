import { randomUUID } from 'node:crypto';

import type { ProductKey } from '../catalog/product-modules.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { CrmAssignmentRuleRepository } from '../repositories/crm-journey.repository.js';
import { CrmLeadRepository } from '../repositories/crm.repository.js';
import { OptionRepository } from '../repositories/option.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { TaskRepository } from '../repositories/task.repository.js';
import type { AutomationExecutorDeps } from './automation-executor.js';

export type ConnectorNodeDef = {
  type: string;
  label: string;
  group: string;
  requiresProduct: ProductKey;
};

const crmLeads = new CrmLeadRepository();
const assignmentRules = new CrmAssignmentRuleRepository();
const projects = new ProjectRepository();
const tasks = new TaskRepository();
const options = new OptionRepository();

export const CONNECTOR_NODE_DEFS: ConnectorNodeDef[] = [
  {
    type: 'action.crm.createLead',
    label: 'Create CRM lead',
    group: 'CRM connector',
    requiresProduct: 'crm',
  },
  {
    type: 'action.wrk.createTask',
    label: 'Create Work task',
    group: 'Work connector',
    requiresProduct: 'wrk',
  },
];

export function connectorNodesForProducts(enabled: Set<ProductKey>): ConnectorNodeDef[] {
  return CONNECTOR_NODE_DEFS.filter((n) => enabled.has(n.requiresProduct));
}

export function buildConnectorExecutorDeps(
  workspaceId: string,
  enabled: Set<ProductKey>,
  runSql: <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>,
  fallbackOwner: string | null,
): Pick<AutomationExecutorDeps, 'createCrmLead' | 'createWorkTask'> {
  const deps: Pick<AutomationExecutorDeps, 'createCrmLead' | 'createWorkTask'> = {};

  if (enabled.has('crm')) {
    deps.createCrmLead = async (lead) => {
      const id = randomUUID();
      await runSql(async (tx) => {
        let ownerUserId = lead.ownerUserId ?? null;
        if (ownerUserId === null) {
          ownerUserId = await assignmentRules.pickOwner(tx, workspaceId, { source: lead.source ?? null });
        }
        await crmLeads.insert(tx, {
          id,
          workspaceId,
          firstName: lead.firstName,
          lastName: lead.lastName,
          email: lead.email ?? null,
          phone: lead.phone ?? null,
          companyName: lead.companyName ?? null,
          source: lead.source ?? 'automation',
          ownerUserId: ownerUserId ?? fallbackOwner,
          status: 'new',
          score: 0,
        });
      });
      return { leadId: id };
    };
  }

  if (enabled.has('wrk')) {
    deps.createWorkTask = async (input) => {
      const id = randomUUID();
      await runSql(async (tx) => {
        const project = await projects.findInWorkspace(tx, workspaceId, input.projectId);
        if (project === null) {
          throw new Error('Project not found in this workspace');
        }
        const taskType = await options.findSystemByCode(tx, 'task_type', 'task');
        const status = await options.findSystemByCode(tx, 'status', 'planned');
        const priority = await options.findSystemByCode(tx, 'priority', 'medium');
        if (!taskType || !status || !priority) {
          throw new Error('Work option defaults are not configured');
        }
        const creator = fallbackOwner ?? input.assigneeId;
        if (!creator) {
          throw new Error('Work task node requires a workflow owner or assignee');
        }
        await tasks.insert(tx, {
          id,
          projectId: input.projectId,
          parentId: null,
          name: input.name,
          description: input.description ?? null,
          taskTypeId: taskType.id,
          statusId: status.id,
          priorityId: priority.id,
          assigneeId: input.assigneeId ?? null,
          assignedBy: input.assigneeId ? fallbackOwner : null,
          startOn: null,
          dueOn: input.dueOn ?? null,
          estimateMinutes: null,
          blockedReason: null,
          customFields: {},
          createdBy: creator,
        });
      });
      return { taskId: id, projectId: input.projectId };
    };
  }

  return deps;
}
