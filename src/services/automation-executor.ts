import { gunzipSync, gzipSync } from 'node:zlib';

import type { WorkflowGraph } from '../dtos/automation.schema.js';
import { aiCredFromSecret, chatCompletion } from './automation-ai.js';
import { runAutomationCode } from './automation-code-sandbox.js';
import {
  evaluateCondition,
  renderValue,
  withExpressionScope,
  type ExpressionScope,
} from './automation-expressions.js';
import { isAppNode, runAppNode } from './automation-app-connectors.js';
import { isExtendedNode, runExtendedNode, type ExtendedNodeDeps } from './automation-extended-nodes.js';
import { applyHttpCredential } from './automation-oauth.js';
import { runPostgresQuery, type PostgresCred } from './automation-external-db.js';
import { sendSmtpMail, smtpCredFromSecret } from './automation-email.js';
import { slackIncomingWebhookPost, slackWebhookFromSecret } from './automation-slack.js';
import { formFieldsFromTrigger, validateFormSubmission } from './automation-form.js';
import { mysqlCredFromSecret, runMysqlQuery } from './automation-mysql.js';
import { telegramSendMessage } from './automation-telegram.js';
import {
  aggregateField,
  applyQueryParams,
  applyTemplateValue,
  base64Transform,
  filterItems,
  hashText,
  interpolateString,
  jsonToXml,
  limitItems,
  markdownTransform,
  newUuid,
  omitKeys,
  parseJsonText,
  pickKeys,
  removeDuplicateItems,
  renameKeysMap,
  resolveHeaderMap,
  resolveJsonPath,
  sortItemsByField,
  splitOutField,
  summarizeItems,
  xmlToJson,
} from './automation-node-ops.js';

type GraphNode = WorkflowGraph['nodes'][number] & { data?: Record<string, unknown> };
type GraphEdge = WorkflowGraph['edges'][number];

function nodeType(node: GraphNode): string {
  const fromData = node.data?.nodeType;
  if (typeof fromData === 'string' && fromData.length > 0) return fromData;
  return node.type;
}

export type NodeRunLog = {
  nodeId: string;
  nodeType: string;
  status: 'success' | 'error' | 'skipped' | 'waiting';
  startedAt: string;
  finishedAt: string;
  output?: unknown;
  error?: string;
  attempts?: number;
  durationMs?: number;
  /** Error was handled by the node's on-error setting and the run kept going. */
  handled?: 'continue' | 'errorOutput';
};

export type ExecutionContext = {
  items: unknown[];
  json: Record<string, unknown>;
};

export type AutomationExecutorDeps = ExtendedNodeDeps & {
  workspaceId: string;
  createCrmLead?: (input: {
    firstName: string;
    lastName: string;
    email?: string | null;
    phone?: string | null;
    companyName?: string | null;
    source?: string | null;
    ownerUserId?: string | null;
  }) => Promise<{ leadId: string }>;
  updateCrmLead?: (
    leadId: string,
    patch: { status?: string; ownerUserId?: string; score?: number; notes?: string },
  ) => Promise<{ leadId: string; updated: string[] }>;
  logCrmActivity?: (input: {
    kind: string;
    title: string;
    description?: string | null;
    dueAt?: string | null;
    leadId?: string | null;
    dealId?: string | null;
    contactId?: string | null;
    ownerUserId?: string | null;
  }) => Promise<{ activityId: string }>;
  enrollCrmSequence?: (input: {
    sequenceId: string;
    leadId?: string | null;
    contactId?: string | null;
    dealId?: string | null;
    ownerUserId?: string | null;
  }) => Promise<{ enrolled: boolean; enrollmentId: string | null; reason: string | null }>;
  createWorkTask?: (input: {
    projectId: string;
    name: string;
    description?: string | null;
    assigneeId?: string | null;
    dueOn?: string | null;
  }) => Promise<{ taskId: string; projectId: string }>;
  resolveCredential?: (credentialId: string) => Promise<Record<string, unknown> | null>;
  runCustomConnector?: (
    connectorId: string,
    operationKey: string,
    payload: Record<string, unknown>,
  ) => Promise<{ status: number; body: unknown }>;
  runSubWorkflow?: (workflowId: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  dataTable?: {
    insertRow: (tableId: string, data: Record<string, unknown>) => Promise<unknown>;
    listRows: (tableId: string, limit: number) => Promise<unknown[]>;
    getRow: (tableId: string, rowId: string) => Promise<unknown>;
    updateRow: (tableId: string, rowId: string, data: Record<string, unknown>) => Promise<unknown>;
    deleteRow: (tableId: string, rowId: string) => Promise<boolean>;
  };
};

/** A branch of the run that is queued to execute `nodeId` with `ctx`. */
export type PendingBranch = {
  nodeId: string;
  ctx: ExecutionContext;
  fromNodeId: string | null;
};

export type ExecutionWaitState = {
  nodeId: string;
  nodeType: string;
  prompt: string;
  channel: string;
  context: ExecutionContext;
  /** Parallel branches that had not run yet when the run paused. */
  pending?: PendingBranch[];
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDefaultHandle(handle: string | null | undefined): boolean {
  return !handle || handle === 'default' || handle === 'out';
}

/** Every edge leaving `nodeId` through `handle` — all of them run (fan-out). */
function nextTargets(nodeId: string, edges: GraphEdge[], handle: string | null): string[] {
  const out = edges.filter((e) => e.source === nodeId);
  if (handle === 'error') return out.filter((e) => e.sourceHandle === 'error').map((e) => e.target);
  if (handle?.startsWith('?')) {
    const strict = handle.slice(1);
    return out.filter((e) => e.sourceHandle === strict).map((e) => e.target);
  }
  if (handle) {
    const match = out.filter((e) => e.sourceHandle === handle);
    if (match.length > 0) return match.map((e) => e.target);
    return out.filter((e) => isDefaultHandle(e.sourceHandle)).map((e) => e.target);
  }
  return out.filter((e) => e.sourceHandle !== 'error').map((e) => e.target);
}

type NodeErrorSettings = {
  maxTries: number;
  waitBetweenMs: number;
  onError: 'stop' | 'continue' | 'errorOutput';
};

function nodeErrorSettings(node: GraphNode): NodeErrorSettings {
  const d = node.data ?? {};
  const retry = d.retryOnFail === true;
  const maxTries = retry ? Math.min(Math.max(Math.trunc(Number(d.maxTries ?? 3)) || 3, 1), 5) : 1;
  const waitBetweenMs = retry ? Math.min(Math.max(Number(d.waitBetweenTries ?? 1000) || 0, 0), 30_000) : 0;
  const onError = d.onError === 'continue' || d.onError === 'errorOutput' ? d.onError : 'stop';
  return { maxTries, waitBetweenMs, onError };
}

function nodeLabel(node: GraphNode): string {
  const label = node.data?.label;
  return typeof label === 'string' ? label.trim() : '';
}

function combineMergeInputs(node: GraphNode, inputs: ExecutionContext[]): ExecutionContext {
  if (inputs.length === 1) return inputs[0]!;
  const mode = String(node.data?.mode ?? 'combine');
  if (mode === 'first' || mode === 'chooseBranch') return inputs[0]!;
  const items = inputs.flatMap((c) => c.items);
  if (mode === 'append') {
    return { items, json: { ...inputs[0]!.json, items, count: items.length } };
  }
  const json: Record<string, unknown> = Object.assign({}, ...inputs.map((c) => c.json));
  json.mergedBranches = inputs.length;
  return { items: [json], json };
}

function findStartNode(nodes: GraphNode[], mode: string): GraphNode | undefined {
  if (mode === 'webhook') {
    return nodes.find((n) => nodeType(n) === 'trigger.webhook');
  }
  if (mode === 'form') {
    return nodes.find((n) => nodeType(n) === 'trigger.form');
  }
  if (mode === 'app-event') {
    return nodes.find((n) => nodeType(n) === 'trigger.app.event');
  }
  if (mode === 'schedule') {
    return (
      nodes.find((n) => nodeType(n) === 'trigger.schedule') ??
      nodes.find((n) => nodeType(n) === 'trigger.poll')
    );
  }
  if (mode === 'subworkflow') {
    return (
      nodes.find((n) => nodeType(n) === 'trigger.subworkflow') ??
      nodes.find((n) => nodeType(n).startsWith('trigger.'))
    );
  }
  if (mode === 'error') {
    return (
      nodes.find((n) => nodeType(n) === 'trigger.error') ??
      nodes.find((n) => nodeType(n).startsWith('trigger.'))
    );
  }
  return nodes.find((n) => nodeType(n).startsWith('trigger.')) ?? nodes[0];
}

function resolveField(ctx: ExecutionContext, key: string): unknown {
  if (key.includes('{{')) return renderValue(key, ctx.json);
  return resolveJsonPath(ctx.json, key);
}

function postgresCredFromSecret(cred: Record<string, unknown> | null): PostgresCred | null {
  if (!cred || cred.type !== 'postgres') return null;
  const host = typeof cred.host === 'string' ? cred.host : '';
  const database = typeof cred.database === 'string' ? cred.database : '';
  const user = typeof cred.user === 'string' ? cred.user : typeof cred.username === 'string' ? cred.username : '';
  const password = typeof cred.password === 'string' ? cred.password : '';
  if (!host || !database || !user) return null;
  return {
    host,
    port: typeof cred.port === 'number' ? cred.port : Number(cred.port ?? 5432),
    database,
    user,
    password,
    ssl: cred.ssl === true,
  };
}

function strField(ctx: ExecutionContext, node: GraphNode, field: string, fallback: string): string {
  const raw = node.data?.[field];
  if (typeof raw === 'string' && raw.length > 0) {
    if (raw.includes('{{')) return interpolateString(ctx.json, raw);
    if (raw.startsWith('$json.')) return String(resolveJsonPath(ctx.json, raw) ?? fallback);
    return raw;
  }
  const fromCtx = ctx.json[field];
  if (fromCtx !== undefined && fromCtx !== null) return String(fromCtx);
  return fallback;
}

/** Configured value only (never falls back to an input field of the same name). */
function optionalDataField(ctx: ExecutionContext, node: GraphNode, field: string): string | undefined {
  const raw = node.data?.[field];
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const value = raw.includes('{{') || raw.startsWith('$json.') ? String(renderValue(raw, ctx.json) ?? '') : raw;
  return value.trim() === '' ? undefined : value.trim();
}

function pinnedInputForNode(data: Record<string, unknown> | undefined): Record<string, unknown> | null {
  const raw = data?.pinnedInput;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return null;
}

function isReachable(startId: string, targetId: string, edges: GraphEdge[]): boolean {
  if (startId === targetId) return true;
  const queue = [startId];
  const seen = new Set<string>([startId]);
  while (queue.length > 0) {
    const id = queue.shift()!;
    const outs = edges.filter((e) => e.source === id);
    for (const e of outs) {
      if (e.target === targetId) return true;
      if (!seen.has(e.target)) {
        seen.add(e.target);
        queue.push(e.target);
      }
    }
  }
  return false;
}

export type ExecutionMode =
  | 'manual'
  | 'webhook'
  | 'form'
  | 'app-event'
  | 'schedule'
  | 'subworkflow'
  | 'error'
  | 'api'
  | 'mcp'
  | 'replay';

export type ExecuteGraphOptions = {
  mode?: ExecutionMode;
  /** Stop after this node completes (must be reachable from the trigger). */
  stopAtNodeId?: string;
  /**
   * Resume a paused run. Either continue at `fromNodeId`, or follow every edge leaving
   * `afterNodeId` through `handle` (fan-out aware). `pending` restores parked branches.
   */
  resume?: {
    fromNodeId?: string | null;
    afterNodeId?: string;
    handle?: string | null;
    context: ExecutionContext;
    priorLogs: NodeRunLog[];
    pending?: PendingBranch[];
  };
  /** Exposed to expressions as `$execution` / `$workflow`. */
  executionId?: string;
  workflow?: { id: string; name: string };
  /** Workspace variables exposed to expressions as `$vars`. */
  variables?: Record<string, unknown>;
};

export type ExecuteGraphResult = {
  logs: NodeRunLog[];
  context: ExecutionContext;
  error?: string;
  failedNodeId?: string;
  waiting?: ExecutionWaitState;
};

/** Hard ceiling so a misconfigured graph can never spin forever. */
const MAX_STEPS_PER_RUN = 2_000;

export async function executeWorkflowGraph(
  graph: WorkflowGraph,
  triggerData: Record<string, unknown> = {},
  deps: AutomationExecutorDeps,
  modeOrOptions: ExecutionMode | ExecuteGraphOptions = 'manual',
): Promise<ExecuteGraphResult> {
  const opts: ExecuteGraphOptions = typeof modeOrOptions === 'string' ? { mode: modeOrOptions } : modeOrOptions;
  const nodes = graph.nodes as GraphNode[];
  const scope: ExpressionScope = {
    nodes: {},
    trigger: { ...triggerData },
    execution: { id: opts.executionId ?? null, mode: opts.mode ?? 'manual' },
    workflow: opts.workflow ? { ...opts.workflow } : {},
    vars: { ...(opts.variables ?? {}) },
  };
  if (opts.resume) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    for (const log of opts.resume.priorLogs) {
      if (log.status !== 'success' || !log.output || typeof log.output !== 'object') continue;
      const node = byId.get(log.nodeId);
      if (node) recordNodeOutput(scope, node, log.output);
      if (log.nodeType.startsWith('trigger.')) scope.trigger = log.output as Record<string, unknown>;
    }
  }
  return withExpressionScope(scope, () => walkGraph(graph, triggerData, deps, opts, scope));
}

function recordNodeOutput(scope: ExpressionScope, node: GraphNode, output: unknown) {
  scope.nodes[node.id] = output;
  const label = nodeLabel(node);
  if (label) {
    scope.nodes[label] = output;
    scope.nodes[label.toLowerCase()] = output;
  }
}

async function walkGraph(
  graph: WorkflowGraph,
  triggerData: Record<string, unknown>,
  deps: AutomationExecutorDeps,
  opts: ExecuteGraphOptions,
  scope: ExpressionScope,
): Promise<ExecuteGraphResult> {
  const mode = opts.mode ?? 'manual';
  const stopAtNodeId = opts.stopAtNodeId;
  const nodes = graph.nodes as GraphNode[];
  const edges = graph.edges as GraphEdge[];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const logs: NodeRunLog[] = opts.resume ? [...opts.resume.priorLogs] : [];
  const queue: (PendingBranch & { merged?: boolean })[] = [];
  let lastCtx: ExecutionContext = opts.resume
    ? opts.resume.context
    : { items: [triggerData], json: { ...triggerData } };

  /** When test-running up to one step, only branches that lead to it are worth running. */
  const leadsToStop = stopAtNodeId ? nodesThatReach(stopAtNodeId, edges) : null;
  const enqueue = (fromNodeId: string, handle: string | null, ctx: ExecutionContext) => {
    for (const target of nextTargets(fromNodeId, edges, handle)) {
      if (leadsToStop && !leadsToStop.has(target)) continue;
      queue.push({ nodeId: target, ctx, fromNodeId });
    }
  };

  if (opts.resume) {
    if (opts.resume.afterNodeId) {
      enqueue(opts.resume.afterNodeId, opts.resume.handle ?? null, opts.resume.context);
    } else if (opts.resume.fromNodeId) {
      queue.push({ nodeId: opts.resume.fromNodeId, ctx: opts.resume.context, fromNodeId: null });
    }
    queue.push(...(opts.resume.pending ?? []));
  } else {
    const start = findStartNode(nodes, mode);
    if (!start) return { logs, context: lastCtx, error: 'Workflow has no trigger node' };
    if (stopAtNodeId && !isReachable(start.id, stopAtNodeId, edges)) {
      return { logs, context: lastCtx, error: 'Selected step is not reachable from the trigger' };
    }
    queue.push({ nodeId: start.id, ctx: lastCtx, fromNodeId: null });
  }

  /** Branch outputs parked at a Merge until every live inbound branch has arrived. */
  const mergeInbox = new Map<string, Map<string, ExecutionContext>>();
  const traversed = new Set<string>();
  let steps = 0;

  const parkedBranches = (): PendingBranch[] => {
    const parked: PendingBranch[] = queue.map(({ nodeId, ctx, fromNodeId }) => ({ nodeId, ctx, fromNodeId }));
    for (const [mergeId, box] of mergeInbox) {
      for (const [fromNodeId, ctx] of box) parked.push({ nodeId: mergeId, ctx, fromNodeId });
    }
    return parked;
  };

  for (;;) {
    let branch = queue.shift();
    if (!branch) {
      const next = mergeInbox.entries().next();
      if (next.done) break;
      const [mergeId, box] = next.value;
      mergeInbox.delete(mergeId);
      const mergeNode = byId.get(mergeId);
      if (!mergeNode) continue;
      branch = { nodeId: mergeId, ctx: combineMergeInputs(mergeNode, [...box.values()]), fromNodeId: null, merged: true };
    }

    const node = byId.get(branch.nodeId);
    if (!node) continue;
    const type = nodeType(node);

    if (branch.fromNodeId) {
      const edgeKey = `${branch.fromNodeId}>${node.id}`;
      if (traversed.has(edgeKey)) {
        return { logs, context: lastCtx, error: 'Workflow graph loop detected', failedNodeId: node.id };
      }
      traversed.add(edgeKey);
    }
    if (++steps > MAX_STEPS_PER_RUN) {
      return { logs, context: lastCtx, error: `Run exceeded ${MAX_STEPS_PER_RUN} steps`, failedNodeId: node.id };
    }

    if (type === 'flow.merge' && !branch.merged) {
      const box = mergeInbox.get(node.id) ?? new Map<string, ExecutionContext>();
      box.set(branch.fromNodeId ?? `branch-${box.size}`, branch.ctx);
      mergeInbox.set(node.id, box);
      const inbound = new Set(
        edges
          .filter((e) => e.target === node.id)
          .map((e) => e.source)
          .filter((src) => !leadsToStop || leadsToStop.has(src)),
      );
      if (![...inbound].every((src) => box.has(src))) continue;
      mergeInbox.delete(node.id);
      branch = { ...branch, ctx: combineMergeInputs(node, [...box.values()]), merged: true };
    }

    if (type === 'flow.sticky') {
      enqueue(node.id, null, branch.ctx);
      continue;
    }

    let input = branch.ctx;
    if (stopAtNodeId && node.id === stopAtNodeId) {
      const pinned = pinnedInputForNode(node.data);
      if (pinned) input = { items: [pinned], json: pinned };
    }

    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    if (node.data?.disabled === true && !type.startsWith('trigger.')) {
      logs.push({ nodeId: node.id, nodeType: type, status: 'skipped', startedAt, finishedAt: startedAt });
      recordNodeOutput(scope, node, input.json);
      enqueue(node.id, null, input);
      continue;
    }

    const settings = nodeErrorSettings(node);
    let outcome: StepOutcome | null = null;
    let failure = '';
    let attempts = 0;
    while (attempts < settings.maxTries) {
      attempts++;
      try {
        outcome = await runNodeStep(node, type, input, triggerData, deps, mode);
        break;
      } catch (err) {
        failure = err instanceof Error ? err.message : 'Node failed';
        if (attempts < settings.maxTries && settings.waitBetweenMs > 0) await sleep(settings.waitBetweenMs);
      }
    }
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;

    if (!outcome) {
      const errorInfo = { message: failure, nodeId: node.id, nodeName: nodeLabel(node) || type, nodeType: type, attempts };
      if (settings.onError === 'stop') {
        logs.push({ nodeId: node.id, nodeType: type, status: 'error', startedAt, finishedAt, error: failure, attempts, durationMs });
        return { logs, context: input, error: failure, failedNodeId: node.id };
      }
      const json = { ...input.json, error: errorInfo };
      const handled: ExecutionContext = { items: [json], json };
      logs.push({
        nodeId: node.id,
        nodeType: type,
        status: 'error',
        startedAt,
        finishedAt,
        error: failure,
        attempts,
        durationMs,
        handled: settings.onError,
        output: json,
      });
      recordNodeOutput(scope, node, json);
      lastCtx = handled;
      enqueue(node.id, settings.onError === 'errorOutput' ? 'error' : null, handled);
      continue;
    }

    recordNodeOutput(scope, node, outcome.ctx.json);
    if (outcome.waiting) {
      logs.push({
        nodeId: node.id,
        nodeType: type,
        status: 'waiting',
        startedAt,
        finishedAt,
        output: outcome.waiting,
      });
      return {
        logs,
        context: outcome.ctx,
        waiting: {
          nodeId: node.id,
          nodeType: type,
          prompt: outcome.waiting.prompt,
          channel: outcome.waiting.channel,
          context: outcome.ctx,
          pending: parkedBranches(),
        },
      };
    }

    logs.push({
      nodeId: node.id,
      nodeType: type,
      status: 'success',
      startedAt,
      finishedAt,
      output: outcome.output ?? outcome.ctx.json,
      attempts,
      durationMs,
    });
    lastCtx = outcome.ctx;
    if (stopAtNodeId && node.id === stopAtNodeId) return { logs, context: outcome.ctx };
    enqueue(node.id, outcome.handle, outcome.ctx);
  }

  return { logs, context: lastCtx };
}

function nodesThatReach(targetId: string, edges: GraphEdge[]): Set<string> {
  const seen = new Set<string>([targetId]);
  const queue = [targetId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const e of edges) {
      if (e.target === id && !seen.has(e.source)) {
        seen.add(e.source);
        queue.push(e.source);
      }
    }
  }
  return seen;
}

type StepOutcome = {
  ctx: ExecutionContext;
  /** Output handle to follow; null follows every default edge. */
  handle: string | null;
  /** Shown in the run log when it should differ from the context. */
  output?: unknown;
  waiting?: { prompt: string; channel: string };
};

async function runNodeStep(
  node: GraphNode,
  type: string,
  input: ExecutionContext,
  triggerData: Record<string, unknown>,
  deps: AutomationExecutorDeps,
  mode: ExecutionMode,
): Promise<StepOutcome> {
  let ctx = input;
  if (isAppNode(type)) {
    const r = await runAppNode(node, type, ctx.json, deps);
    return { ctx: { items: [r.json], json: r.json }, handle: null, output: r.output };
  }
  if (isExtendedNode(type)) {
    const r = await runExtendedNode(node, type, ctx.json, deps);
    return { ctx: { items: r.items ?? [r.json], json: r.json }, handle: r.handle, output: r.output };
  }
  if (type === 'trigger.poll') {
    const url = String(node.data?.url ?? '');
    if (!url.startsWith('http://') && !url.startsWith('https://')) throw new Error('Poll trigger requires an http(s) URL');
    const res = await fetch(url, { method: String(node.data?.method ?? 'GET'), signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep text */
    }
    const json = { ...triggerData, polledAt: new Date().toISOString(), status: res.status, body };
    ctx = { items: [json], json };
  } else if (type.startsWith('trigger.')) {
    ctx = { items: [triggerData], json: { ...triggerData } };
  } else if (type === 'action.set') {
    const fields = renderValue((node.data?.fields as Record<string, unknown>) ?? {}, ctx.json) as Record<
      string,
      unknown
    >;
    ctx = { items: [{ ...ctx.json, ...fields }], json: { ...ctx.json, ...fields } };
  } else if (type === 'action.delay') {
    const ms = Math.min(Number(node.data?.milliseconds ?? 0), 60_000);
    if (ms > 0) await sleep(ms);
  } else if (type === 'flow.if') {
    const conditions = ifConditions(node);
    const combinator = node.data?.combinator === 'or' ? 'or' : 'and';
    const checks = conditions.map((c) => {
      const actual = resolveField(ctx, c.field);
      const expected = applyTemplateValue(ctx.json, c.value);
      return { field: c.field, operator: c.operator, actual, expected, pass: evaluateCondition(actual, c.operator, expected) };
    });
    const pass = combinator === 'or' ? checks.some((c) => c.pass) : checks.every((c) => c.pass);
    const first = checks[0];
    return {
      ctx,
      handle: pass ? 'true' : 'false',
      output: { pass, combinator, actual: first?.actual, expected: first?.expected, checks },
    };
  } else if (type === 'flow.switch') {
    const rules = (node.data?.rules as { field?: string; operator?: string; value?: unknown }[]) ?? [];
    let handle = 'default';
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      const field = String(rule?.field ?? 'status');
      const op = String(rule?.operator ?? 'equals');
      const actual = resolveField(ctx, field);
      if (evaluateCondition(actual, op, applyTemplateValue(ctx.json, rule?.value))) {
        handle = `case-${i}`;
        break;
      }
    }
    return { ctx, handle, output: { matchedHandle: handle } };
  } else if (type === 'action.http') {
    const method = String(node.data?.method ?? 'GET').toUpperCase();
    let url = String(node.data?.url ?? '');
    if (url.includes('{{')) url = interpolateString(ctx.json, url);
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      throw new Error('HTTP node requires an http(s) URL');
    }
    url = applyQueryParams(url, node.data?.query, ctx.json);
    const headers = resolveHeaderMap(node.data?.headers, ctx.json);
    const credId = typeof node.data?.credentialId === 'string' ? node.data.credentialId : null;
    if (credId && deps.resolveCredential) {
      await applyHttpCredential(headers, await deps.resolveCredential(credId));
    }
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(30_000) };
    if (method !== 'GET' && method !== 'HEAD' && node.data?.body !== undefined) {
      init.body = typeof node.data.body === 'string' ? node.data.body : JSON.stringify(node.data.body);
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, init);
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep text */
    }
    ctx = {
      items: [{ status: res.status, body }],
      json: { status: res.status, body },
    };
  } else if (type === 'action.crm.createLead') {
    if (!deps.createCrmLead) throw new Error('CRM lead action is not configured');
    const firstName = strField(ctx, node, 'firstName', 'Automation');
    const lastName = strField(ctx, node, 'lastName', 'Lead');
    const created = await deps.createCrmLead({
      firstName,
      lastName,
      email: strField(ctx, node, 'email', '') || null,
      phone: strField(ctx, node, 'phone', '') || null,
      companyName: strField(ctx, node, 'companyName', '') || null,
      source: strField(ctx, node, 'source', 'automation') || null,
      ownerUserId: typeof node.data?.ownerUserId === 'string' ? node.data.ownerUserId : null,
    });
    ctx = {
      items: [{ leadId: created.leadId }],
      json: { ...ctx.json, leadId: created.leadId },
    };
  } else if (type === 'action.crm.updateLead') {
    if (!deps.updateCrmLead) throw new Error('CRM lead action is not configured');
    const leadId = strField(ctx, node, 'leadId', '');
    if (!leadId) throw new Error('Lead ID is required (e.g. {{ $json.leadId }})');
    const scoreRaw = strField(ctx, node, 'score', '');
    const result = await deps.updateCrmLead(leadId, {
      status: strField(ctx, node, 'status', '') || undefined,
      ownerUserId: optionalDataField(ctx, node, 'ownerUserId'),
      score: scoreRaw === '' ? undefined : Math.max(0, Math.min(100, Math.round(Number(scoreRaw) || 0))),
      notes: optionalDataField(ctx, node, 'notes'),
    });
    ctx = { items: [result], json: { ...ctx.json, leadId, leadUpdated: result.updated } };
  } else if (type === 'action.crm.logActivity') {
    if (!deps.logCrmActivity) throw new Error('CRM activity action is not configured');
    const dueInDays = Number(node.data?.dueInDays ?? '');
    const created = await deps.logCrmActivity({
      kind: String(node.data?.kind ?? 'task'),
      title: strField(ctx, node, 'title', 'Follow up'),
      description: optionalDataField(ctx, node, 'description') ?? null,
      dueAt: Number.isFinite(dueInDays) && String(node.data?.dueInDays ?? '') !== ''
        ? new Date(Date.now() + dueInDays * 86_400_000).toISOString()
        : null,
      leadId: optionalDataField(ctx, node, 'leadId') ?? null,
      dealId: optionalDataField(ctx, node, 'dealId') ?? null,
      contactId: optionalDataField(ctx, node, 'contactId') ?? null,
      ownerUserId: optionalDataField(ctx, node, 'ownerUserId') ?? null,
    });
    ctx = { items: [created], json: { ...ctx.json, activityId: created.activityId } };
  } else if (type === 'action.crm.enrollSequence') {
    if (!deps.enrollCrmSequence) throw new Error('CRM sequence action is not configured');
    const sequenceId = strField(ctx, node, 'sequenceId', '');
    if (!sequenceId) throw new Error('Choose a sales sequence');
    const result = await deps.enrollCrmSequence({
      sequenceId,
      leadId: optionalDataField(ctx, node, 'leadId') ?? null,
      dealId: optionalDataField(ctx, node, 'dealId') ?? null,
      contactId: optionalDataField(ctx, node, 'contactId') ?? null,
      ownerUserId: optionalDataField(ctx, node, 'ownerUserId') ?? null,
    });
    ctx = { items: [result], json: { ...ctx.json, sequenceEnrollment: result } };
  } else if (type === 'flow.merge') {
    /* join branch — payload unchanged */
  } else if (type === 'flow.loop') {
    const field = String(node.data?.arrayField ?? 'items');
    const arr = resolveJsonPath(ctx.json, field);
    if (!Array.isArray(arr)) throw new Error('Loop step expects an array at the configured field');
    const max = Math.min(Math.max(Number(node.data?.maxItems ?? 50), 1), 500);
    const slice = arr.slice(0, max);
    ctx = {
      items: slice,
      json: { ...ctx.json, loopCount: slice.length, loopItems: slice },
    };
  } else if (type === 'action.json.parse') {
    const raw = String(applyTemplateValue(ctx.json, node.data?.source ?? '') ?? '');
    const parsed = parseJsonText(raw);
    const target = String(node.data?.targetKey ?? 'parsed');
    ctx = {
      items: [parsed],
      json: { ...ctx.json, [target]: parsed },
    };
  } else if (type === 'action.json.stringify') {
    const field = String(node.data?.sourceField ?? 'parsed');
    const value = resolveJsonPath(ctx.json, field);
    const target = String(node.data?.targetKey ?? 'jsonText');
    ctx = {
      items: [value],
      json: { ...ctx.json, [target]: JSON.stringify(value) },
    };
  } else if (type === 'action.crypto.hash') {
    const algo = node.data?.algorithm === 'sha512' ? 'sha512' : 'sha256';
    const input = String(applyTemplateValue(ctx.json, node.data?.input ?? '') ?? '');
    const digest = hashText(algo, input);
    ctx = { items: [{ digest }], json: { ...ctx.json, digest, hash: digest } };
  } else if (type === 'action.crypto.uuid') {
    const id = newUuid();
    const target = String(node.data?.targetKey ?? 'uuid');
    ctx = { items: [{ uuid: id }], json: { ...ctx.json, [target]: id } };
  } else if (type === 'action.crypto.base64') {
    const mode = node.data?.mode === 'decode' ? 'decode' : 'encode';
    const input = String(applyTemplateValue(ctx.json, node.data?.input ?? '') ?? '');
    const output = base64Transform(mode, input);
    ctx = { items: [{ output }], json: { ...ctx.json, base64: output } };
  } else if (type === 'action.date.now') {
    const iso = new Date().toISOString();
    const target = String(node.data?.targetKey ?? 'now');
    ctx = { items: [{ iso }], json: { ...ctx.json, [target]: iso } };
  } else if (type === 'action.util.pick') {
    const keys = String(node.data?.keys ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);
    const picked = pickKeys(ctx.json, keys);
    ctx = { items: [picked], json: { ...ctx.json, ...picked } };
  } else if (type === 'action.util.omit') {
    const keys = String(node.data?.keys ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);
    const next = omitKeys(ctx.json, keys);
    ctx = { items: [next], json: next };
  } else if (type === 'action.data.filter') {
    const field = String(node.data?.field ?? 'status');
    const operator = String(node.data?.operator ?? 'equals');
    const value = applyTemplateValue(ctx.json, node.data?.value);
    const sourceItems = Array.isArray(ctx.json.items) ? (ctx.json.items as unknown[]) : ctx.items;
    const filtered = filterItems(sourceItems, field, operator, value);
    ctx = {
      items: filtered,
      json: { ...ctx.json, items: filtered, filteredCount: filtered.length },
    };
  } else if (type === 'action.data.limit') {
    const maxItems = Number(node.data?.maxItems ?? 10);
    const sourceItems = Array.isArray(ctx.json.items) ? (ctx.json.items as unknown[]) : ctx.items;
    const limited = limitItems(sourceItems, maxItems);
    ctx = {
      items: limited,
      json: { ...ctx.json, items: limited, count: limited.length },
    };
  } else if (type === 'action.data.removeDuplicates') {
    const field = String(node.data?.field ?? 'id');
    const sourceItems = Array.isArray(ctx.json.items) ? (ctx.json.items as unknown[]) : ctx.items;
    const deduped = removeDuplicateItems(sourceItems, field);
    ctx = {
      items: deduped,
      json: { ...ctx.json, items: deduped, uniqueCount: deduped.length },
    };
  } else if (type === 'action.data.splitOut') {
    const field = String(node.data?.field ?? 'items');
    const split = splitOutField(ctx.json, field);
    ctx = {
      items: split,
      json: { ...ctx.json, items: split, count: split.length },
    };
  } else if (type === 'action.data.aggregate') {
    const field = String(node.data?.field ?? '');
    const outputKey = String(node.data?.targetKey ?? 'aggregated');
    const sourceItems = Array.isArray(ctx.json.items) ? (ctx.json.items as unknown[]) : ctx.items;
    const agg = aggregateField(sourceItems, field, outputKey);
    ctx = {
      items: [agg],
      json: { ...ctx.json, ...agg },
    };
  } else if (type === 'action.data.summarize') {
    const field = String(node.data?.field ?? 'amount');
    const opRaw = String(node.data?.operation ?? 'sum');
    const operation = (['count', 'sum', 'avg', 'min', 'max'].includes(opRaw) ? opRaw : 'sum') as
      | 'count'
      | 'sum'
      | 'avg'
      | 'min'
      | 'max';
    const outputKey = String(node.data?.targetKey ?? operation);
    const sourceItems = Array.isArray(ctx.json.items) ? (ctx.json.items as unknown[]) : ctx.items;
    const summary = summarizeItems(sourceItems, field, operation, outputKey);
    ctx = {
      items: [summary],
      json: { ...ctx.json, ...summary },
    };
  } else if (type === 'action.data.renameKeys') {
    let mapping: Record<string, string> = {};
    if (node.data?.mapping && typeof node.data.mapping === 'object' && !Array.isArray(node.data.mapping)) {
      mapping = node.data.mapping as Record<string, string>;
    } else if (typeof node.data?.fromKey === 'string' && typeof node.data?.toKey === 'string') {
      mapping = { [node.data.fromKey]: node.data.toKey };
    }
    const renamed = renameKeysMap(ctx.json, mapping);
    ctx = { items: [renamed], json: renamed };
  } else if (type === 'action.data.sort') {
    const field = String(node.data?.field ?? 'name');
    const direction = node.data?.direction === 'desc' ? 'desc' : 'asc';
    const sourceItems = Array.isArray(ctx.json.items) ? (ctx.json.items as unknown[]) : ctx.items;
    const sorted = sortItemsByField(sourceItems, field, direction);
    ctx = {
      items: sorted,
      json: { ...ctx.json, items: sorted },
    };
  } else if (type === 'action.data.markdown') {
    const mode = node.data?.mode === 'htmlToText' ? 'htmlToText' : 'mdToHtml';
    const input = String(applyTemplateValue(ctx.json, node.data?.input ?? '') ?? '');
    const targetKey = String(node.data?.targetKey ?? 'converted');
    const out = markdownTransform(mode, input);
    ctx = {
      items: [{ [targetKey]: out }],
      json: { ...ctx.json, [targetKey]: out },
    };
  } else if (type === 'flow.stopAndError') {
    const message = strField(ctx, node, 'errorMessage', 'Workflow stopped by Stop and Error step');
    throw new Error(message);
  } else if (type === 'flow.compareDatasets') {
    const fieldA = String(node.data?.fieldA ?? 'left');
    const fieldB = String(node.data?.fieldB ?? 'right');
    const left = resolveJsonPath(ctx.json, fieldA);
    const right = resolveJsonPath(ctx.json, fieldB);
    const equal = JSON.stringify(left) === JSON.stringify(right);
    ctx = {
      items: [{ equal, left, right }],
      json: { ...ctx.json, equal },
    };
  } else if (type === 'flow.noop') {
    /* pass-through */
  } else if (type === 'core.respondToWebhook') {
    const statusCode = Number(node.data?.statusCode ?? 200);
    const body = node.data?.responseBody ? applyTemplateValue(ctx.json, node.data.responseBody) : ctx.json;
    ctx = {
      items: [{ webhookResponse: { statusCode, body } }],
      json: { ...ctx.json, webhookResponse: { statusCode, body } },
    };
  } else if (type === 'core.executionData') {
    const tag = strField(ctx, node, 'searchKey', 'customKey');
    const val = strField(ctx, node, 'searchValue', '');
    ctx = {
      items: [ctx.json],
      json: { ...ctx.json, _executionTags: { ...(ctx.json._executionTags as Record<string, unknown> ?? {}), [tag]: val } },
    };
  } else if (
    type === 'human.approval' ||
    type === 'human.telegramApproval' ||
    type === 'human.emailApproval' ||
    type === 'human.slackApproval' ||
    type === 'human.waitCallback'
  ) {
    const channel =
      type === 'human.telegramApproval'
        ? 'telegram'
        : type === 'human.emailApproval'
          ? 'email'
          : type === 'human.slackApproval'
            ? 'slack'
            : type === 'human.waitCallback'
              ? 'callback'
              : 'inbox';
    const prompt = strField(
      ctx,
      node,
      'prompt',
      type === 'human.waitCallback' ? 'Waiting for an external callback.' : 'Please approve or reject this workflow item.',
    );
    const testDecision = String(node.data?.simulatedDecision ?? 'wait');
    if (type === 'human.waitCallback' && mode === 'manual' && testDecision === 'continue') {
      ctx = { items: [{ callback: ctx.json, resumedAt: new Date().toISOString() }], json: { ...ctx.json, callback: ctx.json } };
      return { ctx, handle: null };
    }
    if (mode === 'manual' && (testDecision === 'approved' || testDecision === 'rejected')) {
      const approved = testDecision === 'approved';
      ctx = {
        items: [{ approved, decision: testDecision }],
        json: { ...ctx.json, approved, approvalDecision: testDecision },
      };
      return { ctx, handle: approved ? 'true' : 'false' };
    }
    return { ctx, handle: null, waiting: { prompt, channel } };
  } else if (type === 'ai.chain.summarize' || type === 'ai.chain.sentiment' || type === 'ai.chain.extract') {
    const credId = typeof node.data?.credentialId === 'string' ? node.data.credentialId : null;
    if (!credId || !deps.resolveCredential) throw new Error('AI step requires an AI model credential');
    const secret = await deps.resolveCredential(credId);
    const aiCred = aiCredFromSecret(secret);
    if (!aiCred) throw new Error('Selected credential is not an AI model connection');
    const targetKey = String(
      node.data?.targetKey ??
        (type === 'ai.chain.summarize' ? 'summary' : type === 'ai.chain.sentiment' ? 'sentiment' : 'extracted'),
    );
    const sourceText = strField(ctx, node, 'input', JSON.stringify(ctx.json));
    const system =
      type === 'ai.chain.summarize'
        ? 'Summarize the user text clearly in 2-4 sentences. Reply with plain text only.'
        : type === 'ai.chain.sentiment'
          ? 'Classify sentiment. Reply with only JSON: {"label":"positive"|"negative"|"neutral","score":0-1}.'
          : 'Extract structured data. Reply with only valid JSON (no markdown fences).';
    const user =
      type === 'ai.chain.extract'
        ? `Instructions: ${strField(ctx, node, 'instructions', 'Extract key fields')}\n\nText:\n${sourceText}`
        : sourceText;
    const reply = await chatCompletion(aiCred, system, user);
    let value: unknown = reply;
    if (type === 'ai.chain.sentiment' || type === 'ai.chain.extract') {
      try {
        value = JSON.parse(reply.replace(/^```(?:json)?\s*|\s*```$/g, ''));
      } catch {
        value = reply;
      }
    }
    ctx = {
      items: [{ ...ctx.json, [targetKey]: value }],
      json: { ...ctx.json, [targetKey]: value },
    };
  } else if (type === 'ai.transform' || type === 'ai.agent') {
    const credId = typeof node.data?.credentialId === 'string' ? node.data.credentialId : null;
    if (!credId || !deps.resolveCredential) throw new Error('AI step requires an AI model credential');
    const secret = await deps.resolveCredential(credId);
    const aiCred = aiCredFromSecret(secret);
    if (!aiCred) throw new Error('Selected credential is not an AI model connection');
    const targetKey = String(node.data?.targetKey ?? (type === 'ai.agent' ? 'agentOutput' : 'aiResult'));
    const system =
      type === 'ai.transform'
        ? 'You transform JSON data. Reply with only valid JSON (no markdown fences) that is the transformed result.'
        : strField(ctx, node, 'systemPrompt', 'You are a helpful workflow assistant.');
    const user =
      type === 'ai.transform'
        ? `Instructions: ${strField(ctx, node, 'instructions', 'Return the input unchanged')}\n\nInput JSON:\n${JSON.stringify(ctx.json)}`
        : `${strField(ctx, node, 'prompt', '')}\n\nContext JSON:\n${JSON.stringify(ctx.json)}`;
    const reply = await chatCompletion(aiCred, system, user);
    let value: unknown = reply;
    if (type === 'ai.transform') {
      try {
        value = JSON.parse(reply.replace(/^```(?:json)?\s*|\s*```$/g, ''));
      } catch {
        value = reply;
      }
    }
    ctx = {
      items: [{ ...ctx.json, [targetKey]: value }],
      json: { ...ctx.json, [targetKey]: value },
    };
  } else if (type === 'flow.executeWorkflow') {
    if (!deps.runSubWorkflow) throw new Error('Sub-workflow execution is not available');
    const workflowId = strField(ctx, node, 'workflowId', '');
    if (!workflowId) throw new Error('Choose a workflow to execute');
    const result = await deps.runSubWorkflow(workflowId, ctx.json);
    const targetKey = String(node.data?.targetKey ?? '');
    const json = targetKey ? { ...ctx.json, [targetKey]: result } : { ...ctx.json, ...result };
    ctx = { items: [json], json };
  } else if (type === 'action.data.compression') {
    const op = node.data?.operation === 'decompress' ? 'decompress' : 'compress';
    const input = String(applyTemplateValue(ctx.json, node.data?.input ?? '') ?? '');
    const targetKey = String(node.data?.targetKey ?? (op === 'compress' ? 'compressed' : 'decompressed'));
    const out =
      op === 'compress'
        ? gzipSync(Buffer.from(input, 'utf8')).toString('base64')
        : gunzipSync(Buffer.from(input, 'base64')).toString('utf8');
    ctx = { items: [{ [targetKey]: out }], json: { ...ctx.json, [targetKey]: out } };
  } else if (type === 'action.data.xml') {
    const op = node.data?.operation === 'xmlToJson' ? 'xmlToJson' : 'jsonToXml';
    const targetKey = String(node.data?.targetKey ?? (op === 'jsonToXml' ? 'xml' : 'parsed'));
    let out: unknown;
    if (op === 'jsonToXml') {
      const field = String(node.data?.sourceField ?? '');
      const value = field ? resolveJsonPath(ctx.json, field) : ctx.json;
      out = jsonToXml(value, String(node.data?.rootName ?? 'root'));
    } else {
      out = xmlToJson(String(applyTemplateValue(ctx.json, node.data?.input ?? '') ?? ''));
    }
    ctx = { items: [{ [targetKey]: out }], json: { ...ctx.json, [targetKey]: out } };
  } else if (type === 'action.code') {
    const code = String(node.data?.code ?? 'return json;');
    const next = runAutomationCode(code, ctx.json, ctx.items);
    ctx = { items: [next], json: next };
  } else if (type === 'action.wrk.createTask') {
    if (!deps.createWorkTask) throw new Error('Work task action is not configured');
    const projectId = strField(ctx, node, 'projectId', '');
    if (!projectId) throw new Error('Work task node requires a projectId');
    const created = await deps.createWorkTask({
      projectId,
      name: strField(ctx, node, 'name', 'Automated task'),
      description: strField(ctx, node, 'description', '') || null,
      assigneeId: typeof node.data?.assigneeId === 'string' ? node.data.assigneeId : null,
      dueOn: typeof node.data?.dueOn === 'string' ? node.data.dueOn : null,
    });
    ctx = {
      items: [{ taskId: created.taskId, projectId: created.projectId }],
      json: { ...ctx.json, taskId: created.taskId, projectId: created.projectId },
    };
  } else if (type === 'action.db.postgres') {
    const credId = typeof node.data?.credentialId === 'string' ? node.data.credentialId : null;
    if (!credId || !deps.resolveCredential) throw new Error('Postgres step requires a database credential');
    const secret = await deps.resolveCredential(credId);
    const pgCred = postgresCredFromSecret(secret);
    if (!pgCred) throw new Error('Selected credential is not a Postgres connection');
    let query = String(applyTemplateValue(ctx.json, node.data?.query ?? '') ?? '').trim();
    if (!query) throw new Error('SQL query is required');
    let params: unknown[] = [];
    const rawParams = node.data?.params;
    if (Array.isArray(rawParams)) {
      params = rawParams;
    } else if (typeof rawParams === 'string' && rawParams.trim()) {
      params = JSON.parse(interpolateString(ctx.json, rawParams)) as unknown[];
    }
    const { rows, rowCount } = await runPostgresQuery(pgCred, query, params);
    ctx = {
      items: rows,
      json: { ...ctx.json, rows, rowCount },
    };
  } else if (type === 'action.telegram.sendMessage') {
    const credId = typeof node.data?.credentialId === 'string' ? node.data.credentialId : null;
    if (!credId || !deps.resolveCredential) throw new Error('Telegram step requires a bot credential');
    const secret = await deps.resolveCredential(credId);
    const token = secret?.type === 'telegramBot' && typeof secret.botToken === 'string' ? secret.botToken : null;
    if (!token) throw new Error('Selected credential is not a Telegram bot token');
    const chatId = strField(ctx, node, 'chatId', '');
    if (!chatId) throw new Error('Chat ID is required');
    const text = strField(ctx, node, 'text', '');
    if (!text) throw new Error('Message text is required');
    const sent = await telegramSendMessage(token, chatId, text);
    ctx = {
      items: [{ messageId: sent.messageId, chatId }],
      json: { ...ctx.json, messageId: sent.messageId, chatId },
    };
  } else if (type === 'action.db.mysql') {
    const credId = typeof node.data?.credentialId === 'string' ? node.data.credentialId : null;
    if (!credId || !deps.resolveCredential) throw new Error('MySQL step requires a database credential');
    const secret = await deps.resolveCredential(credId);
    const mysqlCred = mysqlCredFromSecret(secret);
    if (!mysqlCred) throw new Error('Selected credential is not a MySQL connection');
    let query = String(applyTemplateValue(ctx.json, node.data?.query ?? '') ?? '').trim();
    if (!query) throw new Error('SQL query is required');
    let params: unknown[] = [];
    const rawParams = node.data?.params;
    if (Array.isArray(rawParams)) {
      params = rawParams;
    } else if (typeof rawParams === 'string' && rawParams.trim()) {
      params = JSON.parse(interpolateString(ctx.json, rawParams)) as unknown[];
    }
    const { rows, rowCount } = await runMysqlQuery(mysqlCred, query, params);
    ctx = {
      items: rows,
      json: { ...ctx.json, rows, rowCount },
    };
  } else if (type === 'action.msg.discord') {
    const credId = typeof node.data?.credentialId === 'string' ? node.data.credentialId : null;
    let webhookUrl =
      typeof node.data?.webhookUrl === 'string' ? strField(ctx, node, 'webhookUrl', '') : '';
    if (credId && deps.resolveCredential) {
      const { discordWebhookFromSecret } = await import('./automation-discord.js');
      const secret = await deps.resolveCredential(credId);
      webhookUrl = discordWebhookFromSecret(secret) ?? webhookUrl;
    }
    if (!webhookUrl) throw new Error('Discord step requires a webhook URL or credential');
    const text = strField(ctx, node, 'text', '');
    if (!text) throw new Error('Message text is required');
    const { discordWebhookPost } = await import('./automation-discord.js');
    await discordWebhookPost(webhookUrl, { content: text });
    ctx = {
      items: [{ posted: true, textPreview: text.slice(0, 120) }],
      json: { ...ctx.json, discordPosted: true },
    };
  } else if (type === 'action.msg.slack') {
    const credId = typeof node.data?.credentialId === 'string' ? node.data.credentialId : null;
    let webhookUrl =
      typeof node.data?.webhookUrl === 'string' ? strField(ctx, node, 'webhookUrl', '') : '';
    if (credId && deps.resolveCredential) {
      const secret = await deps.resolveCredential(credId);
      webhookUrl = slackWebhookFromSecret(secret) ?? webhookUrl;
    }
    if (!webhookUrl) throw new Error('Slack step requires a webhook URL or credential');
    const text = strField(ctx, node, 'text', '');
    if (!text) throw new Error('Message text is required');
    await slackIncomingWebhookPost(webhookUrl, { text });
    ctx = {
      items: [{ posted: true, textPreview: text.slice(0, 120) }],
      json: { ...ctx.json, slackPosted: true },
    };
  } else if (type === 'action.msg.sendEmail') {
    const credId = typeof node.data?.credentialId === 'string' ? node.data.credentialId : null;
    if (!credId || !deps.resolveCredential) throw new Error('Email step requires an SMTP credential');
    const secret = await deps.resolveCredential(credId);
    const smtpCred = smtpCredFromSecret(secret);
    if (!smtpCred) throw new Error('Selected credential is not an SMTP connection');
    const to = strField(ctx, node, 'to', '');
    const subject = strField(ctx, node, 'subject', '');
    const text = strField(ctx, node, 'text', '');
    if (!to || !subject) throw new Error('Recipient and subject are required');
    const html = typeof node.data?.html === 'string' ? strField(ctx, node, 'html', '') : undefined;
    const sent = await sendSmtpMail(smtpCred, { to, subject, text: text || subject, html: html || undefined });
    ctx = {
      items: [{ messageId: sent.messageId, to }],
      json: { ...ctx.json, messageId: sent.messageId, to },
    };
  } else if (type === 'core.dataTable') {
    if (!deps.dataTable) throw new Error('Data table operations are not available');
    const tableId = strField(ctx, node, 'tableId', '');
    if (!tableId) throw new Error('Choose a data table');
    const op = String(node.data?.operation ?? 'insert');
    const targetKey = String(node.data?.targetKey ?? 'tableResult');
    if (op === 'insert') {
      const sourceField = String(node.data?.sourceField ?? '');
      const data =
        sourceField && ctx.json[sourceField] && typeof ctx.json[sourceField] === 'object'
          ? (ctx.json[sourceField] as Record<string, unknown>)
          : { ...ctx.json };
      const row = await deps.dataTable.insertRow(tableId, data);
      ctx = { items: [row as Record<string, unknown>], json: { ...ctx.json, [targetKey]: row } };
    } else if (op === 'list') {
      const limit = Math.min(Math.max(Number(node.data?.limit ?? 50), 1), 500);
      const rows = await deps.dataTable.listRows(tableId, limit);
      ctx = { items: rows as Record<string, unknown>[], json: { ...ctx.json, [targetKey]: rows, rows } };
    } else if (op === 'get' || op === 'update' || op === 'delete') {
      const rowId = strField(ctx, node, 'rowId', '');
      if (!rowId) throw new Error('Row ID is required');
      if (op === 'get') {
        const row = await deps.dataTable.getRow(tableId, rowId);
        ctx = { items: [row as Record<string, unknown>], json: { ...ctx.json, [targetKey]: row } };
      } else if (op === 'delete') {
        const ok = await deps.dataTable.deleteRow(tableId, rowId);
        ctx = { items: [{ deleted: ok, rowId }], json: { ...ctx.json, deleted: ok, rowId } };
      } else {
        const sourceField = String(node.data?.sourceField ?? '');
        const data =
          sourceField && ctx.json[sourceField] && typeof ctx.json[sourceField] === 'object'
            ? (ctx.json[sourceField] as Record<string, unknown>)
            : { ...ctx.json };
        const row = await deps.dataTable.updateRow(tableId, rowId, data);
        ctx = { items: [row as Record<string, unknown>], json: { ...ctx.json, [targetKey]: row } };
      }
    } else {
      throw new Error(`Unknown data table operation: ${op}`);
    }
  } else if (type === 'core.form') {
    const fields = formFieldsFromTrigger((node.data ?? {}) as Record<string, unknown>);
    const shaped = fields.length > 0 ? validateFormSubmission(fields, ctx.json) : ctx.json;
    const targetKey = String(node.data?.targetKey ?? 'form');
    ctx = {
      items: [{ ...ctx.json, [targetKey]: shaped, formFields: shaped }],
      json: { ...ctx.json, [targetKey]: shaped, formFields: shaped },
    };
  } else {
    ctx = { items: [ctx.json], json: ctx.json };
  }
  return { ctx, handle: null };
}

function ifConditions(node: GraphNode): { field: string; operator: string; value: unknown }[] {
  const raw = node.data?.conditions;
  if (Array.isArray(raw) && raw.length > 0) {
    return raw
      .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === 'object')
      .map((c) => ({
        field: String(c.field ?? ''),
        operator: String(c.operator ?? 'equals'),
        value: c.value,
      }))
      .filter((c) => c.field.length > 0);
  }
  return [
    {
      field: String(node.data?.field ?? 'status'),
      operator: String(node.data?.operator ?? 'equals'),
      value: node.data?.value,
    },
  ];
}
