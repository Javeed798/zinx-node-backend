import { describe, expect, it } from 'vitest';

import type { WorkflowGraph } from '../../src/dtos/automation.schema.js';
import { planFromRules, draftWorkflow } from '../../src/services/automation-copilot.js';
import { evaluateCondition, renderTemplate, renderValue } from '../../src/services/automation-expressions.js';
import { executeWorkflowGraph, type AutomationExecutorDeps } from '../../src/services/automation-executor.js';

const deps: AutomationExecutorDeps = { workspaceId: 'ws' };

function node(id: string, nodeType: string, data: Record<string, unknown> = {}) {
  return { id, type: nodeType, position: { x: 0, y: 0 }, data: { nodeType, label: id, ...data } };
}

function edge(source: string, target: string, sourceHandle?: string) {
  return { id: `${source}-${target}-${sourceHandle ?? 'd'}`, source, target, sourceHandle: sourceHandle ?? null };
}

describe('expressions', () => {
  const json = { name: 'ada lovelace', deal: { amount: 1234.567, tags: ['a', 'b'] }, empty: '' };

  it('resolves nested paths and array indexes', () => {
    expect(renderTemplate('{{ $json.deal.amount }} / {{ $json.deal.tags[1] }}', json)).toBe('1234.567 / b');
  });

  it('applies filters with arguments', () => {
    expect(renderTemplate('{{ $json.name | title }}', json)).toBe('Ada Lovelace');
    expect(renderTemplate('{{ $json.deal.amount | round:1 }}', json)).toBe('1234.6');
    expect(renderTemplate('{{ $json.missing | default:"n/a" }}', json)).toBe('n/a');
    expect(renderTemplate('{{ $json.deal.tags | join:"+" }}', json)).toBe('a+b');
    expect(renderTemplate("{{ '2026-03-05T10:20:00Z' | date:'DD MMM YYYY HH:mm' }}", json)).toBe('05 Mar 2026 10:20');
  });

  it('supports || fallbacks and typed single-expression values', () => {
    expect(renderTemplate('{{ $json.empty || $json.name | upper }}', json)).toBe('ADA LOVELACE');
    expect(renderValue('{{ $json.deal.amount }}', json)).toBe(1234.567);
    expect(renderValue({ n: '{{ $json.deal.tags }}' }, json)).toEqual({ n: ['a', 'b'] });
  });
});

describe('conditions', () => {
  it('compares numbers, dates, lists and regexes', () => {
    expect(evaluateCondition('10', 'gt', '9')).toBe(true);
    expect(evaluateCondition('2026-01-02', 'after', '2026-01-01')).toBe(true);
    expect(evaluateCondition('gold', 'in', 'silver, gold')).toBe(true);
    expect(evaluateCondition('ACME Corp', 'regex', '^acme')).toBe(true);
    expect(evaluateCondition([], 'is_empty', null)).toBe(true);
    expect(evaluateCondition('yes', 'is_true', null)).toBe(true);
    expect(evaluateCondition('Hello World', 'contains', 'world')).toBe(true);
  });
});

describe('executor', () => {
  it('runs every branch of a fan-out and merges them', async () => {
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.manual'),
        node('a', 'action.set', { fields: { a: 1 } }),
        node('b', 'action.set', { fields: { b: '{{ $json.seed | upper }}' } }),
        node('m', 'flow.merge'),
        node('end', 'action.set', { fields: { summary: '{{ $json.a }}-{{ $json.b }}-{{ $node.a.a }}' } }),
      ],
      edges: [edge('t', 'a'), edge('t', 'b'), edge('a', 'm'), edge('b', 'm'), edge('m', 'end')],
    };
    const result = await executeWorkflowGraph(graph, { seed: 'x' }, deps);
    expect(result.error).toBeUndefined();
    expect(result.logs.filter((l) => l.nodeId === 'm')).toHaveLength(1);
    expect(result.context.json.summary).toBe('1-X-1');
  });

  it('flushes a merge when one inbound branch is never taken', async () => {
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.manual'),
        node('if', 'flow.if', { field: 'n', operator: 'gt', value: '5' }),
        node('big', 'action.set', { fields: { size: 'big' } }),
        node('small', 'action.set', { fields: { size: 'small' } }),
        node('m', 'flow.merge'),
      ],
      edges: [edge('t', 'if'), edge('if', 'big', 'true'), edge('if', 'small', 'false'), edge('big', 'm'), edge('small', 'm')],
    };
    const result = await executeWorkflowGraph(graph, { n: 9 }, deps);
    expect(result.context.json.size).toBe('big');
    expect(result.logs.map((l) => l.nodeId)).toEqual(['t', 'if', 'big', 'm']);
  });

  it('does not follow the true branch when the false branch is unconnected', async () => {
    const graph: WorkflowGraph = {
      nodes: [node('t', 'trigger.manual'), node('if', 'flow.if', { field: 'ok', operator: 'is_true' }), node('yes', 'action.set')],
      edges: [edge('t', 'if'), edge('if', 'yes', 'true')],
    };
    const result = await executeWorkflowGraph(graph, { ok: false }, deps);
    expect(result.logs.map((l) => l.nodeId)).toEqual(['t', 'if']);
  });

  it('supports AND / OR multi-condition If', async () => {
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.manual'),
        node('if', 'flow.if', {
          combinator: 'or',
          conditions: [
            { field: 'country', operator: 'equals', value: 'IN' },
            { field: 'amount', operator: 'gte', value: '1000' },
          ],
        }),
        node('yes', 'action.set', { fields: { routed: 'yes' } }),
      ],
      edges: [edge('t', 'if'), edge('if', 'yes', 'true')],
    };
    const result = await executeWorkflowGraph(graph, { country: 'US', amount: 1500 }, deps);
    expect(result.context.json.routed).toBe('yes');
  });

  it('retries a failing node and routes the final failure to the error output', async () => {
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.manual'),
        node('boom', 'flow.stopAndError', {
          errorMessage: 'nope',
          retryOnFail: true,
          maxTries: 3,
          waitBetweenTries: 0,
          onError: 'errorOutput',
        }),
        node('ok', 'action.set', { fields: { path: 'ok' } }),
        node('recover', 'action.set', { fields: { path: 'recovered: {{ $json.error.message }}' } }),
      ],
      edges: [edge('t', 'boom'), edge('boom', 'ok'), edge('boom', 'recover', 'error')],
    };
    const result = await executeWorkflowGraph(graph, {}, deps);
    expect(result.error).toBeUndefined();
    const boom = result.logs.find((l) => l.nodeId === 'boom');
    expect(boom?.attempts).toBe(3);
    expect(boom?.handled).toBe('errorOutput');
    expect(result.context.json.path).toBe('recovered: nope');
    expect(result.logs.some((l) => l.nodeId === 'ok')).toBe(false);
  });

  it('continues past a failure when on-error is continue', async () => {
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.manual'),
        node('boom', 'flow.stopAndError', { errorMessage: 'nope', onError: 'continue' }),
        node('after', 'action.set', { fields: { reached: true } }),
      ],
      edges: [edge('t', 'boom'), edge('boom', 'after')],
    };
    const result = await executeWorkflowGraph(graph, {}, deps);
    expect(result.error).toBeUndefined();
    expect(result.context.json.reached).toBe(true);
  });

  it('stops with failedNodeId by default', async () => {
    const graph: WorkflowGraph = {
      nodes: [node('t', 'trigger.manual'), node('boom', 'flow.stopAndError', { errorMessage: 'nope' })],
      edges: [edge('t', 'boom')],
    };
    const result = await executeWorkflowGraph(graph, {}, deps);
    expect(result.error).toBe('nope');
    expect(result.failedNodeId).toBe('boom');
  });

  it('skips disabled nodes and detects loops', async () => {
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.manual'),
        node('off', 'flow.stopAndError', { disabled: true }),
        node('a', 'action.set'),
        node('b', 'action.set'),
      ],
      edges: [edge('t', 'off'), edge('off', 'a'), edge('a', 'b'), edge('b', 'a')],
    };
    const result = await executeWorkflowGraph(graph, {}, deps);
    expect(result.logs.find((l) => l.nodeId === 'off')?.status).toBe('skipped');
    expect(result.error).toBe('Workflow graph loop detected');
  });

  it('parks parallel branches while waiting for approval and resumes them', async () => {
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.webhook'),
        node('approve', 'human.approval', { prompt: 'ok?' }),
        node('side', 'action.set', { fields: { side: true } }),
        node('after', 'action.set', { fields: { after: '{{ $trigger.id }}' } }),
      ],
      edges: [edge('t', 'approve'), edge('t', 'side'), edge('approve', 'after', 'true')],
    };
    const first = await executeWorkflowGraph(graph, { id: 'r1' }, deps, 'webhook');
    expect(first.waiting?.nodeId).toBe('approve');
    expect(first.waiting?.pending?.map((p) => p.nodeId)).toEqual(['side']);
    const resumed = await executeWorkflowGraph(graph, {}, deps, {
      mode: 'manual',
      resume: {
        afterNodeId: 'approve',
        handle: 'true',
        context: first.waiting!.context,
        priorLogs: first.logs,
        pending: first.waiting!.pending,
      },
    });
    const ran = resumed.logs.map((l) => l.nodeId);
    expect(ran).toContain('side');
    expect(ran).toContain('after');
    expect(resumed.logs.find((l) => l.nodeId === 'after')?.output).toMatchObject({ after: 'r1' });
  });
});

describe('copilot rules planner', () => {
  it('drafts an event-triggered workflow with a condition and ordered actions', () => {
    const plan = planFromRules(
      'When a deal is won over $50k, post to Slack and email ceo@acme.com, then create a follow-up task',
    );
    const types = plan.steps.map((s) => s.nodeType);
    expect(types[0]).toBe('trigger.app.event');
    expect(plan.steps[0]!.params.event).toBe('crm.deal.won');
    expect(types).toContain('flow.if');
    expect(plan.steps.find((s) => s.nodeType === 'flow.if')!.params).toMatchObject({ operator: 'gt', value: '50000' });
    expect(types.indexOf('action.msg.slack')).toBeLessThan(types.indexOf('action.msg.sendEmail'));
    expect(types).not.toContain('action.http');
    expect(types).toContain('action.crm.logActivity');
    expect(plan.edges.find((e) => e.from === 'condition')?.handle).toBe('true');
  });

  it('detects schedules', () => {
    const plan = planFromRules('Every 2 hours call the API and save it to a data table');
    expect(plan.steps[0]!.nodeType).toBe('trigger.schedule');
    expect(plan.scheduleIntervalMinutes).toBe(120);
  });

  it('produces a runnable graph with credential warnings', async () => {
    const draft = await draftWorkflow({
      prompt: 'When a new lead comes in, send a slack message',
      credentials: [],
      appEvents: ['crm.lead.created'],
      ai: null,
    });
    expect(draft.source).toBe('rules');
    expect(draft.graph.nodes).toHaveLength(2);
    expect(draft.graph.edges).toHaveLength(1);
    expect(draft.warnings.some((w) => w.includes('slackWebhook'))).toBe(true);
  });
});
