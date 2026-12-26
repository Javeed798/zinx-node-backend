import { describe, expect, it } from 'vitest';

import type { WorkflowGraph } from '../../src/dtos/automation.schema.js';
import { executeWorkflowGraph, type AutomationExecutorDeps } from '../../src/services/automation-executor.js';
import {
  evaluateFormula,
  formatDateOp,
  formatNumber,
  formatText,
  parseFeed,
  type KeyValueStore,
} from '../../src/services/automation-extended-nodes.js';
import { convertN8nExpression, convertN8nWorkflow, looksLikeN8n } from '../../src/services/automation-n8n-import.js';

function memoryKv(): KeyValueStore {
  const store = new Map<string, unknown>();
  const k = (ns: string, key: string) => `${ns}::${key}`;
  return {
    get: async (ns, key) => store.get(k(ns, key)),
    set: async (ns, key, value) => void store.set(k(ns, key), value),
    delete: async (ns, key) => store.delete(k(ns, key)),
    increment: async (ns, key, by) => {
      const next = Number(store.get(k(ns, key)) ?? 0) + by;
      store.set(k(ns, key), next);
      return next;
    },
    append: async (ns, key, value) => {
      const list = [...((store.get(k(ns, key)) as unknown[]) ?? []), value];
      store.set(k(ns, key), list);
      return list;
    },
  };
}

function node(id: string, nodeType: string, data: Record<string, unknown> = {}) {
  return { id, type: nodeType, position: { x: 0, y: 0 }, data: { nodeType, label: id, ...data } };
}

function edge(source: string, target: string, sourceHandle?: string) {
  return { id: `${source}-${target}-${sourceHandle ?? 'd'}`, source, target, sourceHandle: sourceHandle ?? null };
}

function ran(result: { logs: { nodeId: string }[] }) {
  return result.logs.map((l) => l.nodeId);
}

describe('formatter helpers', () => {
  it('formats and extracts text', () => {
    expect(formatText('title', 'hello wide world', {})).toBe('Hello Wide World');
    expect(formatText('extractEmail', 'reach me at Ada@Example.com today', {})).toBe('Ada@Example.com');
    expect(formatText('extractNumber', 'Total: 1,234.50 USD', {})).toBe(1234.5);
    expect(formatText('slugify', 'Crème brûlée & Co!', {})).toBe('creme-brulee-co');
    expect(formatText('splitName', 'Ada King Lovelace', {})).toEqual({ firstName: 'Ada', lastName: 'King Lovelace' });
    expect(formatText('stripHtml', '<p>Hi<br/>there &amp; you</p>', {})).toBe('Hi\nthere & you');
    expect(formatText('truncate', 'abcdefgh', { length: '3' })).toBe('abc…');
  });

  it('evaluates safe formulas and rejects code', () => {
    expect(evaluateFormula('(2 + 3) * 4 ^ 2 / 10')).toBe(8);
    expect(evaluateFormula('round(10 / 3, 2) + max(1, 5)')).toBe(8.33);
    expect(() => evaluateFormula('process.exit(1)')).toThrow();
    expect(formatNumber('currency', '1234.5', { currency: 'usd', decimals: '0' })).toBe('$1,235');
    expect(formatNumber('round', 2.345, { decimals: '1' })).toBe(2.3);
  });

  it('does date math', () => {
    expect(formatDateOp('add', '2026-01-30T00:00:00Z', { amount: '2', unit: 'days' })).toBe('2026-02-01T00:00:00.000Z');
    expect(formatDateOp('businessDaysAdd', '2026-12-25T09:00:00Z', { amount: '1' })).toBe('2026-12-28T09:00:00.000Z');
    expect(formatDateOp('diff', '2026-01-01T00:00:00Z', { compareTo: '2026-01-11T00:00:00Z', unit: 'days' })).toBe(10);
    expect(formatDateOp('startOf', '2026-03-18T15:00:00Z', { period: 'month' })).toBe('2026-03-01T00:00:00.000Z');
    expect(formatDateOp('format', '2026-03-05T10:20:00Z', { pattern: 'DD MMM YYYY' })).toBe('05 Mar 2026');
  });

  it('parses RSS and Atom feeds', () => {
    const rss = `<rss><channel><item><title><![CDATA[Hello & bye]]></title><link>https://a.test/1</link><guid>g1</guid></item></channel></rss>`;
    expect(parseFeed(rss)[0]).toMatchObject({ title: 'Hello & bye', link: 'https://a.test/1', guid: 'g1' });
    const atom = `<feed><entry><title>Post</title><link href="https://b.test/2"/><id>tag:2</id></entry></feed>`;
    expect(parseFeed(atom)[0]).toMatchObject({ title: 'Post', link: 'https://b.test/2', guid: 'tag:2' });
  });
});

describe('extended flow nodes', () => {
  it('filter stops the branch silently when conditions fail', async () => {
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.manual'),
        node('f', 'flow.filter', { conditions: [{ field: 'amount', operator: 'gt', value: '100' }] }),
        node('after', 'action.set', { fields: { reached: true } }),
      ],
      edges: [edge('t', 'f'), edge('f', 'after')],
    };
    const low = await executeWorkflowGraph(graph, { amount: 5 }, { workspaceId: 'ws' });
    expect(low.error).toBeUndefined();
    expect(ran(low)).toEqual(['t', 'f']);
    const high = await executeWorkflowGraph(graph, { amount: 500 }, { workspaceId: 'ws' });
    expect(ran(high)).toEqual(['t', 'f', 'after']);
  });

  it('dedupe remembers keys across runs', async () => {
    const deps: AutomationExecutorDeps = { workspaceId: 'ws', workflowId: 'wf', kv: memoryKv() };
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.manual'),
        node('d', 'flow.dedupe', { dedupeKey: '{{ $json.email | lower }}' }),
        node('new', 'action.set', { fields: { fresh: true } }),
        node('dup', 'action.set', { fields: { fresh: false } }),
      ],
      edges: [edge('t', 'd'), edge('d', 'new', 'new'), edge('d', 'dup', 'duplicate')],
    };
    const first = await executeWorkflowGraph(graph, { email: 'A@x.io' }, deps);
    const second = await executeWorkflowGraph(graph, { email: 'a@X.io' }, deps);
    expect(ran(first)).toEqual(['t', 'd', 'new']);
    expect(ran(second)).toEqual(['t', 'd', 'dup']);
  });

  it('digest collects until the release count, then emits everything', async () => {
    const deps: AutomationExecutorDeps = { workspaceId: 'ws', workflowId: 'wf', kv: memoryKv() };
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.manual'),
        node('g', 'action.digest', { value: '{{ $json.n }}', releaseCount: 3, separator: ',' }),
        node('out', 'action.set', { fields: { text: '{{ $json.digest.text }}' } }),
      ],
      edges: [edge('t', 'g'), edge('g', 'out', 'released')],
    };
    const r1 = await executeWorkflowGraph(graph, { n: 1 }, deps);
    const r2 = await executeWorkflowGraph(graph, { n: 2 }, deps);
    const r3 = await executeWorkflowGraph(graph, { n: 3 }, deps);
    expect(ran(r1)).toEqual(['t', 'g']);
    expect(ran(r2)).toEqual(['t', 'g']);
    expect(ran(r3)).toEqual(['t', 'g', 'out']);
    expect(r3.context.json.text).toBe('1,2,3');
    const r4 = await executeWorkflowGraph(graph, { n: 4 }, deps);
    expect(ran(r4)).toEqual(['t', 'g']);
  });

  it('rate limit lets N through per window', async () => {
    const deps: AutomationExecutorDeps = { workspaceId: 'ws', workflowId: 'wf', kv: memoryKv() };
    const graph: WorkflowGraph = {
      nodes: [node('t', 'trigger.manual'), node('r', 'flow.rateLimit', { limit: 2, windowMinutes: 60 }), node('ok', 'flow.noop')],
      edges: [edge('t', 'r'), edge('r', 'ok', 'allowed')],
    };
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push(ran(await executeWorkflowGraph(graph, {}, deps)));
    expect(runs).toEqual([['t', 'r', 'ok'], ['t', 'r', 'ok'], ['t', 'r']]);
  });

  it('lookup, validate, storage and $vars work together', async () => {
    const deps: AutomationExecutorDeps = { workspaceId: 'ws', workflowId: 'wf', kv: memoryKv() };
    const graph: WorkflowGraph = {
      nodes: [
        node('t', 'trigger.manual'),
        node('v', 'action.validate', { rules: [{ field: 'email', rule: 'email' }, { field: 'country', rule: 'required' }] }),
        node('bad', 'action.set', { fields: { rejected: true } }),
        node('l', 'flow.lookup', { lookupKey: '{{ $json.country }}', table: [{ key: 'in', value: 'apac@{{ $vars.DOMAIN }}' }], fallback: 'all@x', targetKey: 'owner' }),
        node('s', 'action.storage', { operation: 'increment', namespace: 'stats', key: '{{ $json.owner }}', by: 2, targetKey: 'count' }),
      ],
      edges: [edge('t', 'v'), edge('v', 'l', 'valid'), edge('v', 'bad', 'invalid'), edge('l', 's')],
    };
    const ok = await executeWorkflowGraph(graph, { email: 'a@b.co', country: 'IN' }, deps, { variables: { DOMAIN: 'acme.io' } });
    expect(ran(ok)).toEqual(['t', 'v', 'l', 's']);
    expect(ok.context.json).toMatchObject({ owner: 'apac@acme.io', count: 2 });
    const bad = await executeWorkflowGraph(graph, { email: 'nope' }, deps);
    expect(ran(bad)).toEqual(['t', 'v', 'bad']);
    expect((bad.context.json.validationErrors as unknown[]).length).toBe(2);
  });
});

describe('n8n import', () => {
  const n8n = {
    name: 'Lead router',
    nodes: [
      { name: 'Webhook', type: 'n8n-nodes-base.webhook', position: [0, 0] as [number, number], parameters: { httpMethod: 'POST' } },
      {
        name: 'Is big',
        type: 'n8n-nodes-base.if',
        position: [200, 0] as [number, number],
        parameters: {
          conditions: {
            combinator: 'and',
            conditions: [{ leftValue: '={{ $json.amount }}', rightValue: 1000, operator: { operation: 'gt' } }],
          },
        },
      },
      {
        name: 'Tag',
        type: 'n8n-nodes-base.set',
        position: [400, 0] as [number, number],
        parameters: { assignments: { assignments: [{ name: 'owner', value: "={{ $('Webhook').item.json.email }}" }] } },
      },
      { name: 'Mystery', type: 'n8n-nodes-base.someSaas', position: [400, 200] as [number, number], parameters: {} },
    ],
    connections: {
      Webhook: { main: [[{ node: 'Is big', type: 'main', index: 0 }]] },
      'Is big': { main: [[{ node: 'Tag', type: 'main', index: 0 }], [{ node: 'Mystery', type: 'main', index: 0 }]] },
    },
  };

  it('detects and converts n8n workflows', () => {
    expect(looksLikeN8n(n8n)).toBe(true);
    const report = convertN8nWorkflow(n8n);
    expect(report.name).toBe('Lead router');
    expect(report.graph.nodes.map((n) => n.type)).toEqual(['trigger.webhook', 'flow.if', 'action.set', 'flow.noop']);
    expect(report.graph.nodes[1]!.data).toMatchObject({ conditions: [{ field: 'amount', operator: 'gt', value: 1000 }] });
    expect(report.graph.nodes[2]!.data).toMatchObject({ fields: { owner: '{{ $node["Webhook"].email }}' } });
    expect(report.graph.edges.map((e) => [e.source, e.target, e.sourceHandle ?? null])).toEqual([
      ['n1', 'n2', null],
      ['n2', 'n3', 'true'],
      ['n2', 'n4', 'false'],
    ]);
    expect(report.unsupported).toEqual([{ name: 'Mystery', type: 'n8n-nodes-base.someSaas' }]);
  });

  it('converts n8n expressions to ours', () => {
    expect(convertN8nExpression('={{ $json.a }}')).toBe('{{ $json.a }}');
    expect(convertN8nExpression("={{ $node['X'].json.b }}")).toBe('{{ $node["X"].b }}');
  });

  it('imported graph runs end to end', async () => {
    const { graph } = convertN8nWorkflow(n8n);
    const result = await executeWorkflowGraph(graph, { amount: 5000, email: 'x@y.z' }, { workspaceId: 'ws' }, 'webhook');
    expect(result.error).toBeUndefined();
    expect(result.context.json.owner).toBe('x@y.z');
  });
});
