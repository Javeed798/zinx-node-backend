import type { WorkflowGraph } from '../dtos/automation.schema.js';

type N8nNode = {
  id?: string;
  name: string;
  type: string;
  typeVersion?: number;
  position?: [number, number];
  parameters?: Record<string, unknown>;
  disabled?: boolean;
  notes?: string;
  retryOnFail?: boolean;
  maxTries?: number;
  waitBetweenTries?: number;
  onError?: string;
  continueOnFail?: boolean;
};

type N8nConnection = { node: string; type?: string; index?: number };

export type N8nWorkflow = {
  name?: string;
  nodes: N8nNode[];
  connections?: Record<string, Record<string, N8nConnection[][]>>;
  settings?: Record<string, unknown>;
};

export type ImportReport = {
  name: string;
  graph: WorkflowGraph;
  scheduleIntervalMinutes: number | null;
  mapped: number;
  unsupported: { name: string; type: string }[];
  warnings: string[];
};

export function looksLikeN8n(body: unknown): body is N8nWorkflow {
  if (!body || typeof body !== 'object') return false;
  const nodes = (body as { nodes?: unknown }).nodes;
  return (
    Array.isArray(nodes) &&
    nodes.some((n) => typeof (n as { type?: unknown })?.type === 'string' && String((n as { type: string }).type).includes('n8n-nodes'))
  );
}

/** n8n expressions are `={{ ... }}`; ours drop the `=` and use `$node["Name"]` for other steps. */
export function convertN8nExpression(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  let s = value.startsWith('=') ? value.slice(1) : value;
  s = s.replace(/\$\(\s*['"]([^'"]+)['"]\s*\)\.(?:item|first\(\)|last\(\))\.json/g, '$node["$1"]');
  s = s.replace(/\$node\[\s*['"]([^'"]+)['"]\s*\]\.json/g, '$node["$1"]');
  s = s.replace(/\$input\.(?:item|first\(\))\.json/g, '$json');
  return s;
}

function deep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(deep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v)]));
  }
  return convertN8nExpression(value);
}

const OPERATOR_MAP: Record<string, string> = {
  equals: 'equals',
  notEquals: 'not_equals',
  contains: 'contains',
  notContains: 'not_contains',
  startsWith: 'starts_with',
  endsWith: 'ends_with',
  gt: 'gt',
  gte: 'gte',
  lt: 'lt',
  lte: 'lte',
  larger: 'gt',
  largerEqual: 'gte',
  smaller: 'lt',
  smallerEqual: 'lte',
  exists: 'exists',
  notExists: 'not_exists',
  empty: 'is_empty',
  notEmpty: 'is_not_empty',
  isEmpty: 'is_empty',
  isNotEmpty: 'is_not_empty',
  true: 'is_true',
  false: 'is_false',
  regex: 'regex',
  after: 'after',
  before: 'before',
};

function fieldFromLeft(left: unknown): string {
  const s = String(convertN8nExpression(left) ?? '').trim();
  const m = s.match(/^\{\{\s*\$json\.([\w.[\]"']+)\s*\}\}$/);
  return m ? m[1]! : s;
}

/** Handles both the v2 `conditions.conditions[]` shape and the legacy typed groups. */
function convertConditions(params: Record<string, unknown>) {
  const out: { field: string; operator: string; value: unknown }[] = [];
  const group = params.conditions as Record<string, unknown> | undefined;
  let combinator: 'and' | 'or' = 'and';
  if (group && Array.isArray(group.conditions)) {
    combinator = group.combinator === 'or' ? 'or' : 'and';
    for (const c of group.conditions as Record<string, unknown>[]) {
      const op = c.operator as { operation?: string } | undefined;
      out.push({
        field: fieldFromLeft(c.leftValue),
        operator: OPERATOR_MAP[op?.operation ?? 'equals'] ?? 'equals',
        value: convertN8nExpression(c.rightValue ?? ''),
      });
    }
  } else if (group && typeof group === 'object') {
    for (const list of Object.values(group)) {
      if (!Array.isArray(list)) continue;
      for (const c of list as Record<string, unknown>[]) {
        out.push({
          field: fieldFromLeft(c.value1),
          operator: OPERATOR_MAP[String(c.operation ?? 'equals')] ?? 'equals',
          value: convertN8nExpression(c.value2 ?? ''),
        });
      }
    }
    if (params.combineOperation === 'any') combinator = 'or';
  }
  return { conditions: out, combinator };
}

function setFields(params: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const assignments = (params.assignments as { assignments?: { name: string; value: unknown }[] } | undefined)
    ?.assignments;
  if (Array.isArray(assignments)) {
    for (const a of assignments) fields[a.name] = convertN8nExpression(a.value);
    return fields;
  }
  const values = params.values as Record<string, { name: string; value: unknown }[]> | undefined;
  if (values && typeof values === 'object') {
    for (const list of Object.values(values)) {
      if (!Array.isArray(list)) continue;
      for (const v of list) fields[v.name] = convertN8nExpression(v.value);
    }
  }
  return fields;
}

function keyValueList(raw: unknown): Record<string, string> {
  const params = (raw as { parameters?: { name: string; value: unknown }[] } | undefined)?.parameters;
  if (!Array.isArray(params)) return {};
  return Object.fromEntries(params.map((p) => [p.name, String(convertN8nExpression(p.value) ?? '')]));
}

function scheduleMinutes(params: Record<string, unknown>): number | null {
  const rule = params.rule as { interval?: Record<string, unknown>[] } | undefined;
  const first = rule?.interval?.[0];
  if (!first) return 60;
  const field = String(first.field ?? 'days');
  const per = (k: string, fallback = 1) => Number(first[k] ?? fallback) || fallback;
  switch (field) {
    case 'minutes':
      return per('minutesInterval');
    case 'hours':
      return per('hoursInterval') * 60;
    case 'days':
      return per('daysInterval') * 1440;
    case 'weeks':
      return per('weeksInterval') * 10_080;
    default:
      return 1440;
  }
}

/** Exact-time n8n schedules (cron, "days at 9:00", weekly days, month day) map to cron modes. */
function scheduleNodeData(params: Record<string, unknown>): Record<string, unknown> | null {
  const rule = params.rule as { interval?: Record<string, unknown>[] } | undefined;
  const first = rule?.interval?.[0];
  if (!first) return null;
  const field = String(first.field ?? 'days');
  const hour = Number(first.triggerAtHour ?? 0) || 0;
  const minute = Number(first.triggerAtMinute ?? 0) || 0;
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  if (field === 'cronExpression' && typeof first.expression === 'string') {
    const parts = first.expression.trim().split(/\s+/);
    return { mode: 'cron', cron: parts.length === 6 ? parts.slice(1).join(' ') : parts.join(' ') };
  }
  if (field === 'days' && (Number(first.daysInterval ?? 1) || 1) === 1) return { mode: 'daily', time };
  if (field === 'weeks') {
    const days = Array.isArray(first.triggerAtDay) ? first.triggerAtDay.map(Number) : [1];
    return { mode: 'weekly', time, days };
  }
  if (field === 'months') return { mode: 'monthly', time, dayOfMonth: Number(first.triggerAtDayOfMonth ?? 1) || 1 };
  if (field === 'hours' && (Number(first.hoursInterval ?? 1) || 1) === 1) return { mode: 'hourly', minute };
  return null;
}

type Mapped = { type: string; data: Record<string, unknown>; warning?: string };

function mapNode(n: N8nNode, report: { schedule: number | null }): Mapped | null {
  const p = (n.parameters ?? {}) as Record<string, unknown>;
  const short = n.type.replace(/^@n8n\/n8n-nodes-langchain\./, 'lc.').replace(/^n8n-nodes-base\./, '');
  switch (short) {
    case 'manualTrigger':
      return { type: 'trigger.manual', data: {} };
    case 'webhook':
      return { type: 'trigger.webhook', data: { method: p.httpMethod ?? 'POST' } };
    case 'scheduleTrigger':
    case 'cron':
    case 'interval': {
      const exact = short === 'scheduleTrigger' ? scheduleNodeData(p) : null;
      if (exact) return { type: 'trigger.schedule', data: exact };
      report.schedule = scheduleMinutes(p);
      return { type: 'trigger.schedule', data: {} };
    }
    case 'formTrigger':
      return { type: 'trigger.form', data: { formTitle: p.formTitle ?? n.name } };
    case 'errorTrigger':
      return { type: 'trigger.error', data: {} };
    case 'executeWorkflowTrigger':
      return { type: 'trigger.subworkflow', data: {} };
    case 'if': {
      const c = convertConditions(p);
      return { type: 'flow.if', data: { conditions: c.conditions, combinator: c.combinator } };
    }
    case 'filter': {
      const c = convertConditions(p);
      return { type: 'flow.filter', data: { conditions: c.conditions, combinator: c.combinator } };
    }
    case 'switch': {
      const rules = ((p.rules as { values?: Record<string, unknown>[]; rules?: Record<string, unknown>[] } | undefined)
        ?.values ??
        (p.rules as { rules?: Record<string, unknown>[] } | undefined)?.rules ??
        []) as Record<string, unknown>[];
      return {
        type: 'flow.switch',
        data: {
          rules: rules.map((r) => {
            const c = convertConditions(r);
            return c.conditions[0] ?? { field: fieldFromLeft(p.value1), operator: 'equals', value: convertN8nExpression(r.value2) };
          }),
        },
      };
    }
    case 'merge':
      return { type: 'flow.merge', data: { mode: p.mode === 'append' ? 'append' : p.mode === 'chooseBranch' ? 'first' : 'combine' } };
    case 'noOp':
      return { type: 'flow.noop', data: {} };
    case 'stopAndError':
      return { type: 'flow.stopAndError', data: { message: convertN8nExpression(p.errorMessage ?? 'Stopped') } };
    case 'wait': {
      const amount = Number(p.amount ?? 1);
      const unit = String(p.unit ?? 'seconds');
      const ms = amount * (unit === 'minutes' ? 60_000 : unit === 'hours' ? 3_600_000 : 1_000);
      return {
        type: 'action.delay',
        data: { milliseconds: Math.min(ms, 60_000) },
        warning: ms > 60_000 ? `"${n.name}": waits are capped at 60 seconds.` : undefined,
      };
    }
    case 'set':
      return { type: 'action.set', data: { fields: setFields(p) } };
    case 'httpRequest':
      return {
        type: 'action.http',
        data: {
          method: String(p.method ?? p.requestMethod ?? 'GET').toUpperCase(),
          url: convertN8nExpression(p.url ?? ''),
          headers: keyValueList(p.headerParameters),
          query: keyValueList(p.queryParameters),
          body: p.jsonBody ? convertN8nExpression(p.jsonBody) : Object.keys(keyValueList(p.bodyParameters)).length ? keyValueList(p.bodyParameters) : undefined,
        },
        warning: p.authentication && p.authentication !== 'none' ? `"${n.name}": pick an HTTP credential after import.` : undefined,
      };
    case 'code':
    case 'function':
    case 'functionItem':
      return {
        type: 'action.code',
        data: { code: String(p.jsCode ?? p.functionCode ?? 'return json;') },
        warning: `"${n.name}": review the Code step — n8n helpers like $input.all() need adapting.`,
      };
    case 'slack':
      return {
        type: 'action.msg.slack',
        data: { text: convertN8nExpression(p.text ?? '') },
        warning: `"${n.name}": connect a Slack webhook credential.`,
      };
    case 'emailSend':
      return {
        type: 'action.msg.sendEmail',
        data: {
          to: convertN8nExpression(p.toEmail ?? ''),
          subject: convertN8nExpression(p.subject ?? ''),
          text: convertN8nExpression(p.text ?? p.message ?? ''),
          html: p.html ? convertN8nExpression(p.html) : undefined,
        },
        warning: `"${n.name}": connect an SMTP credential.`,
      };
    case 'discord':
      return { type: 'action.msg.discord', data: { text: convertN8nExpression(p.text ?? p.content ?? '') } };
    case 'telegram':
      return { type: 'action.telegram.sendMessage', data: { chatId: convertN8nExpression(p.chatId ?? ''), text: convertN8nExpression(p.text ?? '') } };
    case 'splitOut':
      return { type: 'action.data.splitOut', data: { field: String(p.fieldToSplitOut ?? 'items') } };
    case 'aggregate':
      return { type: 'action.data.aggregate', data: { field: String((p.fieldsToAggregate as { fieldToAggregate?: { fieldToAggregate?: string }[] })?.fieldToAggregate?.[0]?.fieldToAggregate ?? '') } };
    case 'limit':
      return { type: 'action.data.limit', data: { maxItems: Number(p.maxItems ?? 10) } };
    case 'sort': {
      const f = (p.sortFieldsUi as { sortField?: { fieldName?: string; order?: string }[] })?.sortField?.[0];
      return { type: 'action.data.sort', data: { field: f?.fieldName ?? 'name', direction: f?.order === 'descending' ? 'desc' : 'asc' } };
    }
    case 'removeDuplicates':
      return { type: 'action.data.removeDuplicates', data: { field: String(p.fieldsToCompare ?? 'id') } };
    case 'summarize':
      return { type: 'action.data.summarize', data: {} };
    case 'renameKeys':
      return { type: 'action.data.renameKeys', data: {} };
    case 'xml':
      return { type: 'action.data.xml', data: {} };
    case 'markdown':
      return { type: 'action.data.markdown', data: {} };
    case 'crypto':
      return { type: 'action.crypto.hash', data: { input: convertN8nExpression(p.value ?? ''), algorithm: p.type === 'SHA512' ? 'sha512' : 'sha256' } };
    case 'dateTime':
      return { type: 'action.format.date', data: { operation: 'format', input: convertN8nExpression(p.value ?? '{{ $now }}') } };
    case 'rssFeedRead':
    case 'rssFeedReadTrigger':
      return { type: 'action.rss.read', data: { url: convertN8nExpression(p.url ?? '') } };
    case 'executeWorkflow':
      return { type: 'flow.executeWorkflow', data: {}, warning: `"${n.name}": choose the sub-workflow to run.` };
    case 'respondToWebhook':
      return { type: 'core.respondToWebhook', data: {} };
    case 'postgres':
      return { type: 'action.db.postgres', data: { query: String(p.query ?? '') }, warning: `"${n.name}": connect a Postgres credential.` };
    case 'mySql':
      return { type: 'action.db.mysql', data: { query: String(p.query ?? '') }, warning: `"${n.name}": connect a MySQL credential.` };
    case 'stickyNote':
      return { type: 'flow.sticky', data: { text: String(p.content ?? '') } };
    case 'lc.agent':
      return { type: 'ai.agent', data: { prompt: convertN8nExpression(p.text ?? '') }, warning: `"${n.name}": connect an AI model credential.` };
    case 'lc.chainSummarization':
      return { type: 'ai.chain.summarize', data: {}, warning: `"${n.name}": connect an AI model credential.` };
    case 'lc.sentimentAnalysis':
      return { type: 'ai.chain.sentiment', data: {}, warning: `"${n.name}": connect an AI model credential.` };
    case 'lc.textClassifier':
      return { type: 'ai.chain.classify', data: {}, warning: `"${n.name}": connect an AI model credential and list categories.` };
    case 'lc.informationExtractor':
      return { type: 'ai.chain.extract', data: {}, warning: `"${n.name}": connect an AI model credential.` };
    default:
      return null;
  }
}

function handleFor(n8nType: string, outputIndex: number): string | null {
  const short = n8nType.replace(/^n8n-nodes-base\./, '');
  if (short === 'if') return outputIndex === 0 ? 'true' : 'false';
  if (short === 'switch') return `case-${outputIndex}`;
  if (short === 'filter') return null;
  return outputIndex === 0 ? null : `out-${outputIndex}`;
}

export function convertN8nWorkflow(wf: N8nWorkflow): ImportReport {
  const report = { schedule: null as number | null };
  const nodes: WorkflowGraph['nodes'] = [];
  const unsupported: ImportReport['unsupported'] = [];
  const warnings: string[] = [];
  const idByName = new Map<string, string>();
  const typeByName = new Map<string, string>();

  wf.nodes.forEach((n, index) => {
    const mapped = mapNode(n, report);
    const id = `n${index + 1}`;
    idByName.set(n.name, id);
    typeByName.set(n.name, n.type);
    const [x, y] = n.position ?? [index * 260, 120];
    if (!mapped) {
      unsupported.push({ name: n.name, type: n.type });
      nodes.push({
        id,
        type: 'flow.noop',
        position: { x, y },
        data: {
          nodeType: 'flow.noop',
          label: `${n.name} (needs replacing)`,
          notes: `Imported from n8n node "${n.type}", which has no direct equivalent yet.`,
        },
      });
      return;
    }
    if (mapped.warning) warnings.push(mapped.warning);
    const data: Record<string, unknown> = {
      ...(deep(mapped.data) as Record<string, unknown>),
      nodeType: mapped.type,
      label: n.name,
    };
    if (n.disabled) data.disabled = true;
    if (n.notes) data.notes = n.notes;
    if (n.retryOnFail) {
      data.retryOnFail = true;
      data.maxTries = Math.min(n.maxTries ?? 3, 5);
      data.waitBetweenTries = Math.min(n.waitBetweenTries ?? 1000, 30_000);
    }
    if (n.onError === 'continueErrorOutput') data.onError = 'errorOutput';
    else if (n.onError === 'continueRegularOutput' || n.continueOnFail) data.onError = 'continue';
    nodes.push({ id, type: mapped.type, position: { x, y }, data });
  });

  const edges: WorkflowGraph['edges'] = [];
  for (const [fromName, outputs] of Object.entries(wf.connections ?? {})) {
    const source = idByName.get(fromName);
    if (!source) continue;
    const main = outputs.main ?? [];
    main.forEach((targets, outputIndex) => {
      for (const t of targets ?? []) {
        const target = idByName.get(t.node);
        if (!target) continue;
        const sourceNode = wf.nodes.find((n) => n.name === fromName);
        const isErrorOutput = sourceNode?.onError === 'continueErrorOutput' && outputIndex === main.length - 1 && main.length > 1;
        const handle = isErrorOutput ? 'error' : handleFor(typeByName.get(fromName) ?? '', outputIndex);
        edges.push({
          id: `e${edges.length + 1}`,
          source,
          target,
          ...(handle ? { sourceHandle: handle } : {}),
        });
      }
    });
  }

  if (!nodes.some((n) => String((n.data as Record<string, unknown>)?.nodeType ?? n.type).startsWith('trigger.'))) {
    warnings.push('No supported trigger was found — add one before activating.');
  }

  return {
    name: wf.name?.trim() || 'Imported from n8n',
    graph: { nodes, edges },
    scheduleIntervalMinutes: report.schedule,
    mapped: nodes.length - unsupported.length,
    unsupported,
    warnings,
  };
}
