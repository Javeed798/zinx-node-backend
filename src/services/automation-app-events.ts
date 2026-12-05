import type { WorkflowGraph } from '../dtos/automation.schema.js';

/** Workspace app events that can start an automation. */
export const AUTOMATION_APP_EVENT_CATALOG = [
  { key: 'crm.lead.created', label: 'CRM — Lead created', module: 'crm' as const },
  { key: 'crm.deal.stage_changed', label: 'CRM — Deal stage changed', module: 'crm' as const },
  { key: 'work.task.created', label: 'Work — Task created', module: 'wrk' as const },
  { key: 'work.chat.message_created', label: 'Work — Chat message posted', module: 'wrk' as const },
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
    return true;
  }
  return false;
}
