import type { WorkflowGraph } from '../dtos/automation.schema.js';
import { evaluateCondition, resolvePath } from './automation-expressions.js';

/** Workspace app events that can start an automation. */
export const AUTOMATION_APP_EVENT_CATALOG = [
  { key: 'crm.lead.created', label: 'CRM — Lead created', module: 'crm' as const },
  { key: 'crm.deal.stage_changed', label: 'CRM — Deal stage changed', module: 'crm' as const },
  { key: 'crm.deal.won', label: 'CRM — Deal won', module: 'crm' as const },
  { key: 'crm.deal.lost', label: 'CRM — Deal lost', module: 'crm' as const },
  { key: 'crm.lead.converted', label: 'CRM — Lead converted', module: 'crm' as const },
  { key: 'work.task.created', label: 'Work — Task created', module: 'wrk' as const },
  { key: 'work.chat.message_created', label: 'Work — Chat message posted', module: 'wrk' as const },
  { key: 'scm.requisition.submitted', label: 'Supply Chain — Requisition submitted', module: 'scm' as const },
  { key: 'scm.requisition.approved', label: 'Supply Chain — Requisition approved', module: 'scm' as const },
  { key: 'scm.requisition.rejected', label: 'Supply Chain — Requisition rejected', module: 'scm' as const },
  { key: 'scm.po.approved', label: 'Supply Chain — Purchase order approved', module: 'scm' as const },
  { key: 'scm.po.sent', label: 'Supply Chain — Purchase order sent to vendor', module: 'scm' as const },
  { key: 'scm.grn.posted', label: 'Supply Chain — Goods received', module: 'scm' as const },
  { key: 'scm.inspection.failed', label: 'Supply Chain — Inspection rejected goods', module: 'scm' as const },
  { key: 'scm.stock.low', label: 'Supply Chain — Stock at reorder level', module: 'scm' as const },
  { key: 'scm.invoice.exception', label: 'Supply Chain — Invoice match exception', module: 'scm' as const },
  { key: 'scm.invoice.approved', label: 'Supply Chain — Invoice approved', module: 'scm' as const },
  { key: 'scm.payment.recorded', label: 'Supply Chain — Vendor payment recorded', module: 'scm' as const },
  { key: 'scm.vendor.approved', label: 'Supply Chain — Vendor approved', module: 'scm' as const },
  { key: 'scm.asset.assigned', label: 'Supply Chain — Asset assigned', module: 'scm' as const },
  { key: 'scm.asset.returned', label: 'Supply Chain — Asset returned', module: 'scm' as const },
  { key: 'scm.asset.incident', label: 'Supply Chain — Asset incident reported', module: 'scm' as const },
  { key: 'scm.contract.expiring', label: 'Supply Chain — Contract expiring', module: 'scm' as const },
  { key: 'scm.license.expiring', label: 'Supply Chain — License expiring', module: 'scm' as const },
  { key: 'scm.maintenance.due', label: 'Supply Chain — Maintenance due', module: 'scm' as const },
] as const;

export type AutomationAppEventKey = (typeof AUTOMATION_APP_EVENT_CATALOG)[number]['key'];

export function appEventKeysFromGraph(graph: WorkflowGraph): string[] {
  const keys = new Set<string>();
  for (const raw of graph.nodes ?? []) {
    const data = (raw.data ?? {}) as Record<string, unknown>;
    const nodeType = String(data.nodeType ?? raw.type ?? '');
    if (nodeType !== 'trigger.app.event') continue;
    const event = typeof data.event === 'string' ? data.event.trim() : '';
    if (event) keys.add(event);
  }
  return [...keys];
}

export function isKnownAppEventKey(key: string): key is AutomationAppEventKey {
  return AUTOMATION_APP_EVENT_CATALOG.some((row) => row.key === key);
}

/** True when an active trigger node matches the event and optional channel filter. */
export function graphAcceptsAppEvent(
  graph: WorkflowGraph,
  eventKey: string,
  payload: Record<string, unknown>,
): boolean {
  for (const raw of graph.nodes ?? []) {
    const data = (raw.data ?? {}) as Record<string, unknown>;
    const nodeType = String(data.nodeType ?? raw.type ?? '');
    if (nodeType !== 'trigger.app.event') continue;
    const event = typeof data.event === 'string' ? data.event.trim() : '';
    if (event !== eventKey) continue;
    const filterChannel =
      typeof data.channelId === 'string' && data.channelId.trim() ? data.channelId.trim() : null;
    if (filterChannel) {
      const msgChannel = typeof payload.channelId === 'string' ? payload.channelId : '';
      if (msgChannel !== filterChannel) continue;
    }
    const filterField = typeof data.filterField === 'string' ? data.filterField.trim() : '';
    if (filterField) {
      const operator = typeof data.filterOperator === 'string' ? data.filterOperator : 'equals';
      const actual = resolvePath({ event: eventKey, ...payload }, filterField);
      if (!evaluateCondition(actual, operator, data.filterValue)) continue;
    }
    return true;
  }
  return false;
}
