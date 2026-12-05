import { gunzipSync, gzipSync } from 'node:zlib';

import type { WorkflowGraph } from '../dtos/automation.schema.js';
import { aiCredFromSecret, chatCompletion } from './automation-ai.js';
import { runAutomationCode } from './automation-code-sandbox.js';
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
};

export type ExecutionContext = {
  items: unknown[];
  json: Record<string, unknown>;
};

export type AutomationExecutorDeps = {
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
  createWorkTask?: (input: {
    projectId: string;
    name: string;
    description?: string | null;
    assigneeId?: string | null;
    dueOn?: string | null;
  }) => Promise<{ taskId: string; projectId: string }>;
  resolveCredential?: (credentialId: string) => Promise<Record<string, unknown> | null>;
  runSubWorkflow?: (workflowId: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  dataTable?: {
    insertRow: (tableId: string, data: Record<string, unknown>) => Promise<unknown>;
    listRows: (tableId: string, limit: number) => Promise<unknown[]>;
    getRow: (tableId: string, rowId: string) => Promise<unknown>;
    updateRow: (tableId: string, rowId: string, data: Record<string, unknown>) => Promise<unknown>;
    deleteRow: (tableId: string, rowId: string) => Promise<boolean>;
  };
};

export type ExecutionWaitState = {
  nodeId: string;
  nodeType: string;
  prompt: string;
  channel: string;
  context: ExecutionContext;
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function evalCondition(actual: unknown, op: string, expected: unknown): boolean {
  switch (op) {
    case 'equals':
      return String(actual ?? '') === String(expected ?? '');
    case 'not_equals':
      return String(actual ?? '') !== String(expected ?? '');
    case 'contains':
      return String(actual ?? '').includes(String(expected ?? ''));
    case 'exists':
      return actual !== undefined && actual !== null && String(actual).length > 0;
    default:
      return Boolean(actual);
  }
}

function pickNext(nodeId: string, edges: GraphEdge[], handle?: string | null): string | null {
  const out = edges.filter((e) => e.source === nodeId);
  if (handle) {
    const match = out.find((e) => e.sourceHandle === handle);
    if (match) return match.target;
  }
  const def = out.find((e) => !e.sourceHandle || e.sourceHandle === 'default' || e.sourceHandle === 'out');
  return def?.target ?? out[0]?.target ?? null;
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
    return nodes.find((n) => nodeType(n) === 'trigger.schedule');
  }
  if (mode === 'subworkflow') {
    return (
      nodes.find((n) => nodeType(n) === 'trigger.subworkflow') ??
      nodes.find((n) => nodeType(n).startsWith('trigger.'))
    );
  }
  return nodes.find((n) => nodeType(n).startsWith('trigger.')) ?? nodes[0];
}

function resolveField(ctx: ExecutionContext, key: string): unknown {
  if (key.startsWith('$json.')) return ctx.json[key.slice(6)];
  if (key in ctx.json) return ctx.json[key];
  return key;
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

export type ExecutionMode = 'manual' | 'webhook' | 'form' | 'app-event' | 'schedule' | 'subworkflow';

export type ExecuteGraphOptions = {
  mode?: ExecutionMode;
  /** Stop after this node completes (must be reachable from the trigger). */
  stopAtNodeId?: string;
  /** Resume a paused run: continue at this node with the saved context. */
  resume?: { fromNodeId: string | null; context: ExecutionContext; priorLogs: NodeRunLog[] };
};

export type ExecuteGraphResult = {
  logs: NodeRunLog[];
  context: ExecutionContext;
  error?: string;
  waiting?: ExecutionWaitState;
};

export async function executeWorkflowGraph(
  graph: WorkflowGraph,
  triggerData: Record<string, unknown> = {},
  deps: AutomationExecutorDeps,
  modeOrOptions: ExecutionMode | ExecuteGraphOptions = 'manual',
): Promise<ExecuteGraphResult> {
  const opts: ExecuteGraphOptions = typeof modeOrOptions === 'string' ? { mode: modeOrOptions } : modeOrOptions;
  const mode = opts.mode ?? 'manual';
  const stopAtNodeId = opts.stopAtNodeId;
  const nodes = graph.nodes as GraphNode[];
  const edges = graph.edges as GraphEdge[];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const logs: NodeRunLog[] = opts.resume ? [...opts.resume.priorLogs] : [];
  let ctx: ExecutionContext = opts.resume
    ? opts.resume.context
    : { items: [triggerData], json: { ...triggerData } };

  let currentId: string | null;
  if (opts.resume) {
    currentId = opts.resume.fromNodeId;
  } else {
    const start = findStartNode(nodes, mode);
    if (!start) return { logs, context: ctx, error: 'Workflow has no trigger node' };
    if (stopAtNodeId && !isReachable(start.id, stopAtNodeId, edges)) {
      return { logs, context: ctx, error: 'Selected step is not reachable from the trigger' };
    }
    currentId = start.id;
  }
  const visited = new Set<string>();

  while (currentId) {
    if (visited.has(currentId)) {
      return { logs, context: ctx, error: 'Workflow graph loop detected' };
    }
    visited.add(currentId);

    const node = byId.get(currentId);
    if (!node) break;

    const type = nodeType(node);
    if (type === 'flow.sticky') {
      currentId = pickNext(node.id, edges, null);
      continue;
    }

    if (stopAtNodeId && node.id === stopAtNodeId) {
      const pinned = pinnedInputForNode(node.data);
      if (pinned) {
        ctx = { items: [pinned], json: pinned };
      }
    }

    const startedAt = new Date().toISOString();
    let branchHandle: string | null = null;

    try {
      if (type.startsWith('trigger.')) {
        ctx = { items: [triggerData], json: { ...triggerData } };
      } else if (type === 'action.set') {
        const fields = (node.data?.fields as Record<string, unknown>) ?? {};
        ctx = { items: [{ ...ctx.json, ...fields }], json: { ...ctx.json, ...fields } };
      } else if (type === 'action.delay') {
        const ms = Math.min(Number(node.data?.milliseconds ?? 0), 60_000);
        if (ms > 0) await sleep(ms);
      } else if (type === 'flow.if') {
        const field = String(node.data?.field ?? 'status');
        const op = String(node.data?.operator ?? 'equals');
        const expected = node.data?.value;
        const actual = resolveField(ctx, field);
        const pass = evalCondition(actual, op, expected);
        branchHandle = pass ? 'true' : 'false';
        logs.push({
          nodeId: node.id,
          nodeType: type,
          status: 'success',
          startedAt,
          finishedAt: new Date().toISOString(),
          output: { pass, actual, expected },
        });
        currentId = pickNext(node.id, edges, branchHandle);
        continue;
      } else if (type === 'flow.switch') {
        const rules = (node.data?.rules as { field?: string; operator?: string; value?: unknown }[]) ?? [];
        let handle = 'default';
        for (let i = 0; i < rules.length; i++) {
          const rule = rules[i];
          const field = String(rule?.field ?? 'status');
          const op = String(rule?.operator ?? 'equals');
          const actual = resolveField(ctx, field);
          if (evalCondition(actual, op, rule?.value)) {
            handle = `case-${i}`;
            break;
          }
        }
        branchHandle = handle;
        logs.push({
          nodeId: node.id,
          nodeType: type,
          status: 'success',
          startedAt,
          finishedAt: new Date().toISOString(),
          output: { matchedHandle: handle },
        });
        currentId = pickNext(node.id, edges, branchHandle);
        continue;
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
          const cred = await deps.resolveCredential(credId);
          if (cred?.type === 'apiKey' && typeof cred.headerName === 'string' && typeof cred.apiKey === 'string') {
            headers[cred.headerName] = cred.apiKey;
          } else if (cred?.type === 'basic' && typeof cred.username === 'string' && typeof cred.password === 'string') {
            headers.Authorization = `Basic ${Buffer.from(`${cred.username}:${cred.password}`).toString('base64')}`;
          }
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
        type === 'human.emailApproval'
      ) {
        const channel =
          type === 'human.telegramApproval' ? 'telegram' : type === 'human.emailApproval' ? 'email' : 'inbox';
        const prompt = strField(ctx, node, 'prompt', 'Please approve or reject this workflow item.');
        const testDecision = String(node.data?.simulatedDecision ?? 'wait');
        if (mode === 'manual' && (testDecision === 'approved' || testDecision === 'rejected')) {
          const approved = testDecision === 'approved';
          branchHandle = approved ? 'true' : 'false';
          ctx = {
            items: [{ approved, decision: testDecision }],
            json: { ...ctx.json, approved, approvalDecision: testDecision },
          };
          logs.push({
            nodeId: node.id,
            nodeType: type,
            status: 'success',
            startedAt,
            finishedAt: new Date().toISOString(),
            output: ctx.json,
          });
          currentId = pickNext(node.id, edges, branchHandle);
          continue;
        }
        logs.push({
          nodeId: node.id,
          nodeType: type,
          status: 'waiting',
          startedAt,
          finishedAt: new Date().toISOString(),
          output: { prompt, channel },
        });
        return {
          logs,
          context: ctx,
          waiting: { nodeId: node.id, nodeType: type, prompt, channel, context: ctx },
        };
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

      logs.push({
        nodeId: node.id,
        nodeType: type,
        status: 'success',
        startedAt,
        finishedAt: new Date().toISOString(),
        output: ctx.json,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Node failed';
      logs.push({
        nodeId: node.id,
        nodeType: type,
        status: 'error',
        startedAt,
        finishedAt: new Date().toISOString(),
        error: message,
      });
      return { logs, context: ctx, error: message };
    }

    if (stopAtNodeId && node.id === stopAtNodeId) {
      return { logs, context: ctx };
    }

    currentId = pickNext(node.id, edges, branchHandle);
  }

  return { logs, context: ctx };
}
