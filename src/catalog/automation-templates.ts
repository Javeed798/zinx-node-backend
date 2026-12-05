import type { WorkflowGraph } from '../dtos/automation.schema.js';

export type AutomationTemplate = {
  id: string;
  name: string;
  description: string;
  graph: WorkflowGraph;
};

/** Starter workflows — core AUT only (no connector nodes). */
export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
  {
    id: 'webhook-echo',
    name: 'Webhook to HTTP forward',
    description: 'Accept a webhook payload and POST it to an external URL.',
    graph: {
      nodes: [
        {
          id: 'trigger-1',
          type: 'trigger.webhook',
          position: { x: 60, y: 120 },
          data: { label: 'Webhook trigger', nodeType: 'trigger.webhook' },
        },
        {
          id: 'http-1',
          type: 'action.http',
          position: { x: 320, y: 120 },
          data: { label: 'HTTP request', nodeType: 'action.http', method: 'POST', url: 'https://example.com/hook' },
        },
      ],
      edges: [{ id: 'e1', source: 'trigger-1', target: 'http-1' }],
    },
  },
  {
    id: 'schedule-ping',
    name: 'Scheduled health ping',
    description: 'Run on an interval and GET a health URL.',
    graph: {
      nodes: [
        {
          id: 'trigger-1',
          type: 'trigger.schedule',
          position: { x: 60, y: 120 },
          data: { label: 'Schedule trigger', nodeType: 'trigger.schedule' },
        },
        {
          id: 'http-1',
          type: 'action.http',
          position: { x: 320, y: 120 },
          data: { label: 'HTTP request', nodeType: 'action.http', method: 'GET', url: 'https://example.com/health' },
        },
      ],
      edges: [{ id: 'e1', source: 'trigger-1', target: 'http-1' }],
    },
  },
  {
    id: 'branch-on-field',
    name: 'Branch on payload field',
    description: 'If a webhook field matches a value, set a flag on the run output.',
    graph: {
      nodes: [
        {
          id: 'trigger-1',
          type: 'trigger.webhook',
          position: { x: 40, y: 140 },
          data: { label: 'Webhook trigger', nodeType: 'trigger.webhook' },
        },
        {
          id: 'if-1',
          type: 'flow.if',
          position: { x: 260, y: 140 },
          data: { label: 'If status', nodeType: 'flow.if', field: 'status', operator: 'equals', value: 'ok' },
        },
        {
          id: 'set-ok',
          type: 'action.set',
          position: { x: 500, y: 80 },
          data: { label: 'Mark OK', nodeType: 'action.set', fields: { branch: 'ok' } },
        },
        {
          id: 'set-fail',
          type: 'action.set',
          position: { x: 500, y: 200 },
          data: { label: 'Mark other', nodeType: 'action.set', fields: { branch: 'other' } },
        },
      ],
      edges: [
        { id: 'e1', source: 'trigger-1', target: 'if-1' },
        { id: 'e2', source: 'if-1', target: 'set-ok', sourceHandle: 'true' },
        { id: 'e3', source: 'if-1', target: 'set-fail', sourceHandle: 'false' },
      ],
    },
  },
];
