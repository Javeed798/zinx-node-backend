import type { ApprovalPolicyDefault, ApproverSpec } from '../approvals/engine.js';
import { AccessLevel } from '../rbac/access-level.js';
import { MFG_APPROVAL_TYPES, MFG_SLUGS as M } from './common.js';

const holders = (slug: string, level: number = AccessLevel.UPDATE): ApproverSpec => ({ type: 'permission', value: slug, level });
const admin: ApproverSpec = { type: 'workspace_admin' };

/** Starting policies, seeded per workspace on first submit and editable from approval settings. */
export const MFG_APPROVAL_DEFAULTS: Record<string, ApprovalPolicyDefault[]> = {
  [MFG_APPROVAL_TYPES.changeOrder]: [
    {
      name: 'Urgent engineering change',
      description: 'Urgent changes need engineering sign-off only, with a short SLA.',
      priority: 10,
      conditions: [{ field: 'priority', op: 'eq', value: 'urgent' }],
      steps: [{ name: 'Engineering', approvers: [holders(M.changeOrders)], slaHours: 8, escalateTo: [admin] }],
    },
    {
      name: 'Engineering change',
      priority: 100,
      conditions: [],
      steps: [
        { name: 'Engineering', approvers: [holders(M.changeOrders)], slaHours: 48 },
        { name: 'Quality', approvers: [holders(M.ncr)], slaHours: 48, when: [{ field: 'changeType', op: 'in', value: ['design', 'quality', 'regulatory'] }] },
        { name: 'Production', approvers: [holders(M.orders)], slaHours: 48, when: [{ field: 'openOrders', op: 'gt', value: 0 }] },
      ],
    },
  ],
};
