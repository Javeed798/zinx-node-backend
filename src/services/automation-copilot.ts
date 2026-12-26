import type { WorkflowGraph } from '../dtos/automation.schema.js';
import { chatCompletion, type AiModelCred } from './automation-ai.js';
import { CONDITION_OPERATORS } from './automation-expressions.js';

export type CopilotCredential = { id: string; name: string; type: string };

export type CopilotStep = {
  key: string;
  nodeType: string;
  label: string;
  params: Record<string, unknown>;
};

export type CopilotDraft = {
  name: string;
  description: string;
  graph: WorkflowGraph;
  scheduleIntervalMinutes: number | null;
  steps: { nodeType: string; label: string }[];
  warnings: string[];
  source: 'ai' | 'rules';
};

type PlanEdge = { from: string; to: string; handle?: 'true' | 'false' | 'error' };

type Plan = {
  name: string;
  steps: CopilotStep[];
  edges: PlanEdge[];
  scheduleIntervalMinutes: number | null;
};

/** Node types the copilot may emit, with the parameters it is allowed to set. */
const COPILOT_NODES: Record<string, { label: string; params: string[]; credentialType?: string }> = {
  'trigger.manual': { label: 'Manual trigger', params: [] },
  'trigger.webhook': { label: 'Webhook', params: [] },
  'trigger.schedule': { label: 'Schedule', params: [] },
  'trigger.form': { label: 'Form submission', params: ['formTitle'] },
  'trigger.app.event': { label: 'App event', params: ['event', 'filterField', 'filterOperator', 'filterValue'] },
  'trigger.error': { label: 'When a workflow fails', params: [] },
  'flow.if': { label: 'If', params: ['field', 'operator', 'value'] },
  'flow.merge': { label: 'Merge', params: ['mode'] },
  'action.delay': { label: 'Wait', params: ['milliseconds'] },
  'action.set': { label: 'Set fields', params: ['fields'] },
  'action.http': { label: 'HTTP request', params: ['method', 'url', 'body'] },
  'action.msg.slack': { label: 'Send Slack message', params: ['text'], credentialType: 'slackWebhook' },
  'action.msg.discord': { label: 'Send Discord message', params: ['text'], credentialType: 'discordWebhook' },
  'action.telegram.sendMessage': {
    label: 'Send Telegram message',
    params: ['chatId', 'text'],
    credentialType: 'telegramBot',
  },
  'action.msg.sendEmail': { label: 'Send email', params: ['to', 'subject', 'text'], credentialType: 'smtp' },
  'action.crm.createLead': { label: 'Create CRM lead', params: ['firstName', 'lastName', 'email', 'companyName', 'source'] },
  'action.crm.updateLead': { label: 'Update CRM lead', params: ['leadId', 'status', 'score'] },
  'action.crm.logActivity': {
    label: 'Log CRM activity',
    params: ['kind', 'title', 'description', 'dueInDays', 'leadId', 'dealId'],
  },
  'action.crm.enrollSequence': { label: 'Enroll in sales sequence', params: ['sequenceId', 'leadId', 'dealId'] },
  'action.wrk.createTask': { label: 'Create Work task', params: ['projectId', 'name', 'description'] },
  'human.approval': { label: 'Ask for approval', params: ['prompt'] },
  'ai.chain.summarize': { label: 'Summarize with AI', params: ['input'], credentialType: 'aiModel' },
  'ai.chain.sentiment': { label: 'Detect sentiment', params: ['input'], credentialType: 'aiModel' },
  'ai.chain.extract': { label: 'Extract data with AI', params: ['input', 'instructions'], credentialType: 'aiModel' },
  'ai.agent': { label: 'AI agent', params: ['prompt', 'systemPrompt'], credentialType: 'aiModel' },
  'core.dataTable': { label: 'Save to data table', params: ['operation'] },
};

type EventProfile = { event: string; label: string; subject: string; text: string };

const EVENT_PROFILES: { match: RegExp; profile: EventProfile }[] = [
  {
    match: /\bdeals?\b[^.]*\bwon\b|\bwin(s|ning)? (a|the)? ?deal/,
    profile: {
      event: 'crm.deal.won',
      label: 'Deal won',
      subject: 'Deal won: {{ $json.deal.name }}',
      text: '🎉 Deal won: {{ $json.deal.name }} — {{ $json.deal.amount | default:0 }} {{ $json.deal.currency | default:"" }}',
    },
  },
  {
    match: /\bdeals?\b[^.]*\blost\b/,
    profile: {
      event: 'crm.deal.lost',
      label: 'Deal lost',
      subject: 'Deal lost: {{ $json.deal.name }}',
      text: 'Deal lost: {{ $json.deal.name }} — reason: {{ $json.deal.lossReason | default:"not recorded" }}',
    },
  },
  {
    match: /\bdeals?\b[^.]*\b(stage|moves?|moved|changes?)\b/,
    profile: {
      event: 'crm.deal.stage_changed',
      label: 'Deal stage changed',
      subject: 'Deal moved: {{ $json.deal.name }}',
      text: 'Deal {{ $json.deal.name }} moved to {{ $json.deal.stageName | default:"a new stage" }}',
    },
  },
  {
    match: /\bleads?\b[^.]*\bconvert/,
    profile: {
      event: 'crm.lead.converted',
      label: 'Lead converted',
      subject: 'Lead converted',
      text: 'Lead {{ $json.leadId }} was converted',
    },
  },
  {
    match: /\b(new|incoming|inbound) leads?\b|\bleads? (is |are |gets? )?(created|added|comes? in|arrives?)/,
    profile: {
      event: 'crm.lead.created',
      label: 'Lead created',
      subject: 'New lead: {{ $json.lead.firstName }} {{ $json.lead.lastName }}',
      text: 'New lead: {{ $json.lead.firstName }} {{ $json.lead.lastName }} ({{ $json.lead.email | default:"no email" }}) from {{ $json.lead.companyName | default:"unknown company" }}',
    },
  },
  {
    match: /\btasks? (is |are )?(created|added)|\bnew tasks?\b/,
    profile: {
      event: 'work.task.created',
      label: 'Task created',
      subject: 'New task: {{ $json.task.name }}',
      text: 'New task: {{ $json.task.name }}',
    },
  },
  {
    match: /\b(chat )?messages? (is |are )?(posted|sent)|\bchat message/,
    profile: {
      event: 'work.chat.message_created',
      label: 'Chat message posted',
      subject: 'New chat message',
      text: '{{ $json.body | truncate:200 }}',
    },
  },
  {
    match: /\bstock\b[^.]*\b(low|reorder)|\blow stock/,
    profile: {
      event: 'scm.stock.low',
      label: 'Stock low',
      subject: 'Low stock alert',
      text: 'Stock is at reorder level: {{ $json | json | truncate:300 }}',
    },
  },
  {
    match: /\brequisitions?\b[^.]*\bsubmitted|\bnew requisition/,
    profile: {
      event: 'scm.requisition.submitted',
      label: 'Requisition submitted',
      subject: 'Requisition submitted',
      text: 'A requisition was submitted: {{ $json | json | truncate:300 }}',
    },
  },
  {
    match: /\binvoice\b[^.]*\bexception/,
    profile: {
      event: 'scm.invoice.exception',
      label: 'Invoice exception',
      subject: 'Invoice match exception',
      text: 'Invoice match exception: {{ $json | json | truncate:300 }}',
    },
  },
  {
    match: /\bpurchase orders?\b[^.]*\bapproved|\bpo\b[^.]*\bapproved/,
    profile: {
      event: 'scm.po.approved',
      label: 'Purchase order approved',
      subject: 'Purchase order approved',
      text: 'Purchase order approved: {{ $json | json | truncate:300 }}',
    },
  },
];

const GENERIC_TEXT = 'Automation update: {{ $json | json | truncate:400 }}';

function titleCase(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase());
}

function scheduleFrom(prompt: string): number | null {
  const every = /every\s+(\d+)\s*(minute|min|hour|hr|day|week)s?/.exec(prompt);
  if (every) {
    const n = Number(every[1]);
    const unit = every[2]!;
    const mult = unit.startsWith('min') ? 1 : unit.startsWith('h') ? 60 : unit === 'day' ? 1440 : 10_080;
    return Math.min(Math.max(n * mult, 1), 43_200);
  }
  if (/\b(hourly|every hour)\b/.test(prompt)) return 60;
  if (/\b(daily|every (day|morning|evening|night)|each (day|morning))\b/.test(prompt)) return 1440;
  if (/\b(weekly|every week|each week|every (monday|tuesday|wednesday|thursday|friday))\b/.test(prompt)) return 10_080;
  if (/\b(monthly|every month)\b/.test(prompt)) return 43_200;
  return null;
}

type Mention = { index: number; step: Omit<CopilotStep, 'key'> };

function firstIndex(prompt: string, re: RegExp): number {
  const m = re.exec(prompt);
  return m ? m.index : -1;
}

/** Deterministic planner: good enough for the common "when X, do Y and Z" requests. */
export function planFromRules(rawPrompt: string): Plan {
  const prompt = rawPrompt.toLowerCase();
  const steps: CopilotStep[] = [];
  const edges: PlanEdge[] = [];
  let scheduleIntervalMinutes: number | null = null;

  const profile = EVENT_PROFILES.find((p) => p.match.test(prompt))?.profile ?? null;
  const subject = profile?.subject ?? 'Automation update';
  const text = profile?.text ?? GENERIC_TEXT;

  let trigger: CopilotStep;
  if (/\b(workflow|automation|run)s? (fails?|errors?)|\bon (failure|error)\b/.test(prompt)) {
    trigger = {
      key: 'trigger',
      nodeType: 'trigger.error',
      label: 'When a workflow fails',
      params: {},
    };
  } else if (profile) {
    trigger = {
      key: 'trigger',
      nodeType: 'trigger.app.event',
      label: `When: ${profile.label}`,
      params: { event: profile.event },
    };
  } else if ((scheduleIntervalMinutes = scheduleFrom(prompt)) !== null) {
    trigger = { key: 'trigger', nodeType: 'trigger.schedule', label: 'On a schedule', params: {} };
  } else if (/\bform\b|\bsubmits?\b|\bsign[- ]?ups?\b/.test(prompt)) {
    trigger = { key: 'trigger', nodeType: 'trigger.form', label: 'Form submitted', params: { formTitle: 'Contact us' } };
  } else if (/\bwebhook\b|\bapi (call|request)s? (comes|arrives)|\bwhen .* (posts?|sends?) (to )?(us|our)/.test(prompt)) {
    trigger = { key: 'trigger', nodeType: 'trigger.webhook', label: 'Webhook received', params: {} };
  } else {
    trigger = { key: 'trigger', nodeType: 'trigger.manual', label: 'Run manually', params: {} };
  }
  steps.push(trigger);

  const errorText =
    trigger.nodeType === 'trigger.error'
      ? '⚠️ Workflow "{{ $json.workflow.name }}" failed at {{ $json.error.nodeName }}: {{ $json.error.message }}'
      : text;

  let condition: CopilotStep | null = null;
  const amount = /(?:over|above|greater than|more than|exceeds?|>|at least|bigger than)\s*\$?\s*([\d,.]+)\s*(k|m)?/.exec(prompt);
  if (amount) {
    const base = Number(amount[1]!.replace(/,/g, ''));
    const value = amount[2] === 'k' ? base * 1000 : amount[2] === 'm' ? base * 1_000_000 : base;
    const field = profile?.event.startsWith('crm.deal') ? 'deal.amount' : /score/.test(prompt) ? 'lead.score' : 'amount';
    condition = {
      key: 'condition',
      nodeType: 'flow.if',
      label: `Only if ${field} > ${value}`,
      params: { field, operator: /at least/.test(amount[0]) ? 'gte' : 'gt', value: String(value) },
    };
  } else {
    const contains = /(?:contains?|mentions?|includes?)\s+["']?([\w@.-]+)["']?/.exec(prompt);
    if (contains && profile) {
      const field = profile.event === 'work.chat.message_created' ? 'body' : 'lead.email';
      condition = {
        key: 'condition',
        nodeType: 'flow.if',
        label: `Only if ${field} contains "${contains[1]}"`,
        params: { field, operator: 'contains', value: contains[1] },
      };
    }
  }

  const mentions: Mention[] = [];
  const add = (re: RegExp, step: Omit<CopilotStep, 'key'>) => {
    const index = firstIndex(prompt, re);
    if (index >= 0) mentions.push({ index, step });
  };

  add(/\bsummar(y|ize|ise)/, {
    nodeType: 'ai.chain.summarize',
    label: 'Summarize with AI',
    params: { input: '{{ $json | json }}', targetKey: 'summary' },
  });
  add(/\bsentiment|\bangry|\bunhappy/, {
    nodeType: 'ai.chain.sentiment',
    label: 'Detect sentiment',
    params: { input: '{{ $json | json }}', targetKey: 'sentiment' },
  });
  add(/\bextract\b/, {
    nodeType: 'ai.chain.extract',
    label: 'Extract data with AI',
    params: { input: '{{ $json | json }}', instructions: 'Extract the key fields as JSON', targetKey: 'extracted' },
  });
  add(/\b(approv(e|al)|sign[- ]off)\b/, {
    nodeType: 'human.approval',
    label: 'Ask for approval',
    params: { prompt: `Please review: ${subject}` },
  });
  add(/\b(wait|delay|pause)\b/, { nodeType: 'action.delay', label: 'Wait', params: { milliseconds: 5000 } });
  add(/\bslack\b/, { nodeType: 'action.msg.slack', label: 'Post to Slack', params: { text: errorText } });
  add(/\bdiscord\b/, { nodeType: 'action.msg.discord', label: 'Post to Discord', params: { text: errorText } });
  add(/\btelegram\b/, {
    nodeType: 'action.telegram.sendMessage',
    label: 'Send Telegram message',
    params: { chatId: '', text: errorText },
  });
  const emailTo = /\b([\w.+-]+@[\w-]+\.[\w.]+)\b/.exec(rawPrompt)?.[1] ?? '';
  add(/\b(e-?mail|mail)\b/, {
    nodeType: 'action.msg.sendEmail',
    label: emailTo ? `Email ${emailTo}` : 'Send email',
    params: {
      to: emailTo || (profile?.event === 'crm.lead.created' ? '{{ $json.lead.email }}' : ''),
      subject: trigger.nodeType === 'trigger.error' ? 'Workflow failed: {{ $json.workflow.name }}' : subject,
      text: errorText,
    },
  });
  add(/\b(follow[- ]?up|call (them|the lead|back)|log (a |an )?(call|activity|note)|schedule (a )?(call|meeting))/, {
    nodeType: 'action.crm.logActivity',
    label: 'Create follow-up',
    params: {
      kind: /\bmeeting\b/.test(prompt) ? 'meeting' : /\bnote\b/.test(prompt) ? 'note' : /\bcall\b/.test(prompt) ? 'call' : 'task',
      title: profile?.event === 'crm.lead.created' ? 'Follow up with {{ $json.lead.firstName }} {{ $json.lead.lastName }}' : 'Follow up',
      dueInDays: /\btomorrow\b/.test(prompt) ? 1 : /\bnext week\b/.test(prompt) ? 7 : 1,
      leadId: profile?.event.startsWith('crm.lead') ? '{{ $json.lead.id || $json.leadId }}' : '',
      dealId: profile?.event.startsWith('crm.deal') ? '{{ $json.dealId }}' : '',
    },
  });
  add(/\b(sequence|cadence|nurture)\b/, {
    nodeType: 'action.crm.enrollSequence',
    label: 'Enroll in sales sequence',
    params: {
      sequenceId: '',
      leadId: profile?.event.startsWith('crm.lead') ? '{{ $json.lead.id || $json.leadId }}' : '',
      dealId: profile?.event.startsWith('crm.deal') ? '{{ $json.dealId }}' : '',
    },
  });
  add(/\b(qualif(y|ied)|mark (it|the lead|them) as|update (the )?lead)/, {
    nodeType: 'action.crm.updateLead',
    label: 'Update lead status',
    params: {
      leadId: '{{ $json.lead.id || $json.leadId }}',
      status: /\bnurture\b/.test(prompt) ? 'nurture' : /\bcontacted\b/.test(prompt) ? 'contacted' : 'qualified',
    },
  });
  add(/\bcreate (a |an )?(new )?lead\b|\badd (them |it )?(as )?(a )?lead\b/, {
    nodeType: 'action.crm.createLead',
    label: 'Create CRM lead',
    params: {
      firstName: '{{ $json.firstName || $json.name | default:"Unknown" }}',
      lastName: '{{ $json.lastName | default:"Lead" }}',
      email: '{{ $json.email }}',
      companyName: '{{ $json.company }}',
      source: trigger.nodeType === 'trigger.form' ? 'web form' : 'automation',
    },
  });
  add(/\bcreate (a |an )?(new )?(work )?task\b|\badd (a )?task\b/, {
    nodeType: 'action.wrk.createTask',
    label: 'Create Work task',
    params: { projectId: '', name: profile ? subject : 'Automated task', description: errorText },
  });
  add(/\b(https?|api|endpoint|(post|send) (it |this |the data )?to (an? |the |our )?(url|webhook|endpoint|server)|call (an |the )?(endpoint|url))\b/, {
    nodeType: 'action.http',
    label: 'Call an API',
    params: { method: 'POST', url: 'https://example.com/hook', body: '{{ $json | json }}' },
  });
  add(/\b(save|store|record|log) (it |them |this )?(to|in|into) (a |the )?(data )?table\b/, {
    nodeType: 'core.dataTable',
    label: 'Save to data table',
    params: { operation: 'insert' },
  });

  mentions.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const actions = mentions
    .filter((m) => {
      if (seen.has(m.step.nodeType)) return false;
      seen.add(m.step.nodeType);
      return true;
    })
    .map((m, i) => ({ ...m.step, key: `step-${i + 1}` }));

  if (actions.length === 0) {
    actions.push({ key: 'step-1', nodeType: 'action.set', label: 'Prepare data', params: { fields: { note: errorText } } });
  }

  const approvalIdx = actions.findIndex((a) => a.nodeType === 'human.approval');
  let prev = trigger.key;
  if (condition) {
    steps.push(condition);
    edges.push({ from: trigger.key, to: condition.key });
    prev = condition.key;
  }
  actions.forEach((step, i) => {
    steps.push(step);
    const handle = (prev === condition?.key || (approvalIdx >= 0 && i === approvalIdx + 1)) ? 'true' : undefined;
    edges.push({ from: prev, to: step.key, ...(handle ? { handle } : {}) });
    prev = step.key;
  });

  const nameSource = profile ? `${profile.label} → ${actions.map((a) => a.label.toLowerCase()).join(', ')}` : rawPrompt;
  return {
    name: titleCase(nameSource.replace(/\s+/g, ' ').trim()).slice(0, 80) || 'New automation',
    steps,
    edges,
    scheduleIntervalMinutes,
  };
}

const AI_SYSTEM_PROMPT = `You design workflow automations. Reply with ONLY JSON (no markdown) shaped as:
{"name": string, "scheduleIntervalMinutes": number|null,
 "steps": [{"key": string, "nodeType": string, "label": string, "params": object}],
 "edges": [{"from": string, "to": string, "handle"?: "true"|"false"|"error"}]}
Rules:
- Exactly one trigger step (nodeType starting with "trigger."), listed first.
- Use only these node types and params:
${Object.entries(COPILOT_NODES)
  .map(([type, def]) => `  ${type}: params ${def.params.length ? def.params.join(', ') : '(none)'}`)
  .join('\n')}
- trigger.app.event "event" must be one of the provided event keys.
- flow.if operators: ${CONDITION_OPERATORS.join(', ')}; its outgoing edges use handle "true" / "false".
- human.approval outgoing edges use handle "true" (approved) / "false" (rejected).
- Reference data with expressions like {{ $json.lead.email }}, {{ $json.deal.amount | round:2 }}, {{ $now | date:'YYYY-MM-DD' }}.
- Keep it minimal: 2-8 steps. Leave IDs you cannot know (projectId, sequenceId, chatId) as "".`;

function parseAiPlan(reply: string): Plan {
  const json = JSON.parse(reply.replace(/^```(?:json)?\s*|\s*```$/g, '')) as Record<string, unknown>;
  const rawSteps = Array.isArray(json.steps) ? json.steps : [];
  const steps: CopilotStep[] = [];
  const keys = new Set<string>();
  for (const raw of rawSteps) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const nodeType = String(r.nodeType ?? '');
    const def = COPILOT_NODES[nodeType];
    const key = String(r.key ?? '');
    if (!def || !key || keys.has(key)) continue;
    const rawParams = r.params && typeof r.params === 'object' ? (r.params as Record<string, unknown>) : {};
    const params: Record<string, unknown> = {};
    for (const p of def.params) if (rawParams[p] !== undefined) params[p] = rawParams[p];
    keys.add(key);
    steps.push({ key, nodeType, label: String(r.label ?? def.label).slice(0, 80), params });
  }
  const triggers = steps.filter((s) => s.nodeType.startsWith('trigger.'));
  if (triggers.length !== 1) throw new Error('AI draft must have exactly one trigger');
  const edges: PlanEdge[] = (Array.isArray(json.edges) ? json.edges : [])
    .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object')
    .map(
      (e): PlanEdge => ({
        from: String(e.from ?? ''),
        to: String(e.to ?? ''),
        handle: e.handle === 'true' || e.handle === 'false' || e.handle === 'error' ? e.handle : undefined,
      }),
    )
    .filter((e) => keys.has(e.from) && keys.has(e.to) && e.from !== e.to);
  const schedule = Number(json.scheduleIntervalMinutes);
  return {
    name: String(json.name ?? 'New automation').slice(0, 120),
    steps: [triggers[0]!, ...steps.filter((s) => s !== triggers[0])],
    edges,
    scheduleIntervalMinutes: Number.isFinite(schedule) && schedule > 0 ? Math.min(Math.round(schedule), 43_200) : null,
  };
}

/** Lays the plan out left-to-right by depth, stacking parallel branches vertically. */
function toGraph(plan: Plan, credentials: CopilotCredential[], warnings: string[]): WorkflowGraph {
  const depth = new Map<string, number>([[plan.steps[0]!.key, 0]]);
  for (let pass = 0; pass < plan.steps.length; pass++) {
    for (const e of plan.edges) {
      const d = depth.get(e.from);
      if (d !== undefined && (depth.get(e.to) ?? -1) < d + 1) depth.set(e.to, d + 1);
    }
  }
  const rows = new Map<number, number>();
  const ids = new Map<string, string>();
  const nodes = plan.steps.map((step, i) => {
    const d = depth.get(step.key) ?? i;
    const row = rows.get(d) ?? 0;
    rows.set(d, row + 1);
    const id = `${step.nodeType.replace(/[^a-z0-9]+/gi, '-')}-${i + 1}`;
    ids.set(step.key, id);
    const def = COPILOT_NODES[step.nodeType];
    const data: Record<string, unknown> = { label: step.label, nodeType: step.nodeType, ...step.params };
    if (def?.credentialType) {
      const matches = credentials.filter((c) => c.type === def.credentialType);
      if (matches.length > 0) {
        data.credentialId = matches[0]!.id;
        if (matches.length > 1) warnings.push(`${step.label}: picked credential "${matches[0]!.name}" — change it if needed.`);
      } else {
        warnings.push(`${step.label}: connect a ${def.credentialType} credential before activating.`);
      }
    }
    for (const required of ['projectId', 'sequenceId', 'chatId', 'url']) {
      if (required in step.params && (step.params[required] === '' || step.params[required] === 'https://example.com/hook')) {
        warnings.push(`${step.label}: set "${required}".`);
      }
    }
    if (step.nodeType === 'action.msg.sendEmail' && !step.params.to) warnings.push(`${step.label}: set a recipient.`);
    return { id, type: step.nodeType, position: { x: 80 + d * 300, y: 140 + row * 160 }, data };
  });
  const edges = plan.edges.map((e, i) => ({
    id: `e${i + 1}`,
    source: ids.get(e.from)!,
    target: ids.get(e.to)!,
    ...(e.handle ? { sourceHandle: e.handle } : {}),
  }));
  return { nodes, edges };
}

export async function draftWorkflow(input: {
  prompt: string;
  credentials: CopilotCredential[];
  appEvents: string[];
  ai: AiModelCred | null;
}): Promise<CopilotDraft> {
  const warnings: string[] = [];
  let plan: Plan | null = null;
  let source: CopilotDraft['source'] = 'rules';
  if (input.ai) {
    try {
      const reply = await chatCompletion(
        input.ai,
        AI_SYSTEM_PROMPT,
        `Available app event keys: ${input.appEvents.join(', ')}\n\nRequest: ${input.prompt}`,
      );
      plan = parseAiPlan(reply);
      source = 'ai';
    } catch (err) {
      warnings.push(`AI draft failed (${err instanceof Error ? err.message : 'unknown error'}); used the built-in planner.`);
    }
  }
  plan ??= planFromRules(input.prompt);
  const graph = toGraph(plan, input.credentials, warnings);
  if (plan.steps[0]?.nodeType === 'trigger.app.event') {
    const event = String(plan.steps[0].params.event ?? '');
    if (!input.appEvents.includes(event)) warnings.push(`The "${event}" event needs its app enabled in this workspace.`);
  }
  return {
    name: plan.name,
    description: input.prompt.trim().slice(0, 2000),
    graph,
    scheduleIntervalMinutes: plan.scheduleIntervalMinutes,
    steps: plan.steps.map((s) => ({ nodeType: s.nodeType, label: s.label })),
    warnings,
    source,
  };
}
