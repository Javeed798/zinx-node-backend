import { randomUUID } from 'node:crypto';

import type { ProductKey } from '../catalog/product-modules.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { CrmActivityRepository, CrmAssignmentRuleRepository } from '../repositories/crm-journey.repository.js';
import { CrmSequenceRepository } from '../repositories/crm-sales.repository.js';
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

type ConnectorDeps = Pick<
  AutomationExecutorDeps,
  'createCrmLead' | 'updateCrmLead' | 'logCrmActivity' | 'enrollCrmSequence' | 'createWorkTask'
>;

const LEAD_STATUSES = new Set(['new', 'contacted', 'working', 'qualified', 'unqualified', 'nurture']);
const ACTIVITY_KINDS = new Set(['task', 'call', 'meeting', 'note', 'email']);

const crmLeads = new CrmLeadRepository();
const activities = new CrmActivityRepository();
const sequences = new CrmSequenceRepository();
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
    type: 'action.crm.updateLead',
    label: 'Update CRM lead',
    group: 'CRM connector',
    requiresProduct: 'crm',
  },
  {
    type: 'action.crm.logActivity',
    label: 'Log CRM activity',
    group: 'CRM connector',
    requiresProduct: 'crm',
  },
  {
    type: 'action.crm.enrollSequence',
    label: 'Enroll in sales sequence',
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
): ConnectorDeps {
  const deps: ConnectorDeps = {};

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

    deps.updateCrmLead = async (leadId, patch) => {
      if (patch.status !== undefined && !LEAD_STATUSES.has(patch.status)) {
        throw new Error(`Lead status must be one of: ${[...LEAD_STATUSES].join(', ')}`);
      }
      const clean: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) if (v !== undefined && v !== '') clean[k] = v;
      await runSql(async (tx) => {
        if ((await crmLeads.find(tx, workspaceId, leadId)) === null) throw new Error('Lead not found in this workspace');
        await crmLeads.update(tx, workspaceId, leadId, clean);
      });
      return { leadId, updated: Object.keys(clean) };
    };

    deps.logCrmActivity = async (input) => {
      if (!ACTIVITY_KINDS.has(input.kind)) {
        throw new Error(`Activity type must be one of: ${[...ACTIVITY_KINDS].join(', ')}`);
      }
      if (!input.leadId && !input.dealId && !input.contactId) {
        throw new Error('Link the activity to a lead, deal or contact');
      }
      const id = randomUUID();
      await runSql(async (tx) => {
        await activities.insert(tx, {
          id,
          workspaceId,
          kind: input.kind,
          title: input.title,
          description: input.description ?? null,
          status: input.kind === 'note' ? 'done' : 'open',
          dueAt: input.dueAt ?? null,
          ownerUserId: input.ownerUserId ?? fallbackOwner,
          leadId: input.leadId ?? null,
          dealId: input.dealId ?? null,
          contactId: input.contactId ?? null,
        });
      });
      return { activityId: id };
    };

    deps.enrollCrmSequence = async (input) =>
      runSql(async (tx) => {
        const sequence = await sequences.find(tx, workspaceId, input.sequenceId);
        if (!sequence) throw new Error('Sales sequence not found in this workspace');
        if (sequence.status !== 'active') return { enrolled: false, enrollmentId: null, reason: 'Sequence is paused' };
        const first = (await sequences.steps(tx, input.sequenceId))[0];
        if (!first) return { enrolled: false, enrollmentId: null, reason: 'Sequence has no steps' };
        const target = input.leadId
          ? { leadId: input.leadId }
          : input.dealId
            ? { dealId: input.dealId }
            : input.contactId
              ? { contactId: input.contactId }
              : null;
        if (!target) throw new Error('Enroll needs a lead, deal or contact ID');
        if (await sequences.activeEnrollmentExists(tx, input.sequenceId, target)) {
          return { enrolled: false, enrollmentId: null, reason: 'Already enrolled' };
        }
        const owner = input.ownerUserId ?? fallbackOwner;
        if (!owner) throw new Error('Enroll needs an owner');
        const enrollmentId = randomUUID();
        await sequences.insertEnrollment(tx, {
          id: enrollmentId,
          workspaceId,
          sequenceId: input.sequenceId,
          ...target,
          ownerUserId: owner,
          nextDueAt: new Date(Date.now() + first.delayDays * 86_400_000).toISOString(),
        });
        return { enrolled: true, enrollmentId, reason: null };
      });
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
