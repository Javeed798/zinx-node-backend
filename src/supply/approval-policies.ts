import type { ApprovalPolicyDefault, ApproverSpec } from '../approvals/engine.js';
import { AccessLevel } from '../rbac/access-level.js';
import { APPROVAL_TYPES, SUPPLY_SLUGS } from './common.js';

const S = SUPPLY_SLUGS;
const holders = (slug: string, level: number = AccessLevel.UPDATE): ApproverSpec => ({ type: 'permission', value: slug, level });
const admin: ApproverSpec = { type: 'workspace_admin' };

/**
 * Seeded per workspace the first time a request of each type is submitted. Thresholds are
 * starting points only — admins edit policies, steps and amounts from the approvals settings.
 */
export const SUPPLY_APPROVAL_DEFAULTS: Record<string, ApprovalPolicyDefault[]> = {
  [APPROVAL_TYPES.requisition]: [
    {
      name: 'Emergency requisition',
      description: 'Urgent requests skip the line manager and go straight to procurement.',
      priority: 10,
      conditions: [{ field: 'isEmergency', op: 'truthy' }],
      steps: [{ name: 'Procurement', approvers: [holders(S.requisitions)], slaHours: 4, escalateTo: [admin] }],
    },
    {
      name: 'Standard requisition',
      priority: 100,
      conditions: [],
      steps: [
        { name: 'Line manager', approvers: [{ type: 'manager' }], slaHours: 48 },
        { name: 'Budget owner', approvers: [holders(S.budgets)], slaHours: 48, when: [{ field: 'overBudget', op: 'truthy' }] },
        { name: 'Procurement', approvers: [holders(S.requisitions)], slaHours: 48 },
      ],
    },
  ],
  [APPROVAL_TYPES.purchaseOrder]: [
    {
      name: 'Purchase order',
      priority: 100,
      conditions: [],
      steps: [
        { name: 'Procurement manager', approvers: [holders(S.purchaseOrders)], slaHours: 48 },
        { name: 'Finance', approvers: [holders(S.budgets)], slaHours: 48, when: [{ field: 'overBudget', op: 'truthy' }] },
        { name: 'Executive', approvers: [admin], slaHours: 72, when: [{ field: 'amount', op: 'gte', value: 50000 }] },
      ],
    },
  ],
  [APPROVAL_TYPES.vendor]: [
    { name: 'Vendor onboarding', priority: 100, conditions: [], steps: [{ name: 'Vendor manager', approvers: [holders(S.capVendorApprove)], slaHours: 72, escalateTo: [admin] }] },
  ],
  [APPROVAL_TYPES.adjustment]: [
    {
      name: 'Stock adjustment',
      priority: 100,
      conditions: [],
      steps: [
        { name: 'Inventory controller', approvers: [holders(S.capStockPost)], slaHours: 24 },
        { name: 'Finance', approvers: [holders(S.budgets)], slaHours: 48, when: [{ field: 'amount', op: 'gte', value: 5000 }] },
      ],
    },
  ],
  [APPROVAL_TYPES.transfer]: [
    { name: 'Inter-warehouse transfer', priority: 100, conditions: [], steps: [{ name: 'Warehouse manager', approvers: [holders(S.transfers)], slaHours: 24 }] },
  ],
  [APPROVAL_TYPES.purchaseReturn]: [
    { name: 'Purchase return', priority: 100, conditions: [], steps: [{ name: 'Procurement', approvers: [holders(S.returns)], slaHours: 48 }] },
  ],
  [APPROVAL_TYPES.invoice]: [
    {
      name: 'Matched invoice',
      priority: 50,
      conditions: [{ field: 'matchStatus', op: 'eq', value: 'matched' }, { field: 'suspectedDuplicate', op: 'neq', value: true }],
      steps: [{ name: 'Accounts payable', approvers: [holders(S.invoices)], slaHours: 48 }],
    },
    {
      name: 'Invoice requiring review',
      priority: 100,
      conditions: [],
      steps: [
        { name: 'Accounts payable', approvers: [holders(S.invoices)], slaHours: 48 },
        { name: 'Finance controller', approvers: [holders(S.capMatchOverride)], slaHours: 48 },
      ],
    },
  ],
  [APPROVAL_TYPES.assetAssignment]: [
    {
      name: 'Asset assignment',
      description: 'Assignments made outside an approved requisition by someone other than the asset manager.',
      priority: 100,
      conditions: [],
      steps: [{ name: 'Asset manager', approvers: [holders(S.assets)], slaHours: 24, when: [{ field: 'requiresApproval', op: 'truthy' }] }],
    },
  ],
  [APPROVAL_TYPES.disposal]: [
    {
      name: 'Asset disposal',
      priority: 100,
      conditions: [],
      steps: [
        { name: 'Asset manager', approvers: [holders(S.assets)], slaHours: 72 },
        { name: 'Finance', approvers: [holders(S.capAssetDispose)], slaHours: 72 },
      ],
    },
  ],
  [APPROVAL_TYPES.maintenance]: [
    {
      name: 'Maintenance spend',
      priority: 100,
      conditions: [],
      steps: [{ name: 'Maintenance manager', approvers: [holders(S.maintenance)], slaHours: 24, when: [{ field: 'amount', op: 'gt', value: 0 }] }],
    },
  ],
  [APPROVAL_TYPES.contract]: [
    {
      name: 'Contract',
      priority: 100,
      conditions: [],
      steps: [
        { name: 'Contract owner', approvers: [holders(S.contracts)], slaHours: 72 },
        { name: 'Executive', approvers: [admin], slaHours: 96, when: [{ field: 'amount', op: 'gte', value: 100000 }] },
      ],
    },
  ],
  [APPROVAL_TYPES.agreement]: [
    {
      name: 'Purchase agreement',
      priority: 100,
      conditions: [],
      steps: [
        { name: 'Sourcing manager', approvers: [holders(S.agreements)], slaHours: 72 },
        { name: 'Finance', approvers: [holders(S.budgets)], slaHours: 72, when: [{ field: 'amount', op: 'gte', value: 50000 }] },
        { name: 'Executive', approvers: [admin], slaHours: 96, when: [{ field: 'amount', op: 'gte', value: 250000 }] },
      ],
    },
  ],
};
