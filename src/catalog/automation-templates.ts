import type { WorkflowGraph } from '../dtos/automation.schema.js';

export type AutomationTemplate = {
  id: string;
  name: string;
  description: string;
  category?: string;
  /** Node types or apps the template uses, for gallery chips. */
  apps?: string[];
  /** Minutes of manual work one run saves (prefilled into workflow settings). */
  minutesSaved?: number;
  graph: WorkflowGraph;
};

type Step = [id: string, type: string, label: string, data?: Record<string, unknown>, at?: [number, number]];
type Link = [source: string, target: string, handle?: string];

/** Lays steps out left-to-right; pass `links` for branches, otherwise steps are chained in order. */
function flow(steps: Step[], links?: Link[]): WorkflowGraph {
  const nodes = steps.map(([id, type, label, data, at], i) => ({
    id,
    type,
    position: { x: at?.[0] ?? 60 + i * 260, y: at?.[1] ?? 140 },
    data: { ...(data ?? {}), label, nodeType: type },
  }));
  const pairs: Link[] = links ?? steps.slice(1).map((s, i) => [steps[i]![0], s[0]] as Link);
  const edges = pairs.map(([source, target, handle], i) => ({
    id: `e${i + 1}`,
    source,
    target,
    ...(handle ? { sourceHandle: handle } : {}),
  }));
  return { nodes, edges };
}

/** Starter workflows — core AUT only (no connector nodes). */
export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
  {
    id: 'webhook-echo',
    name: 'Webhook to HTTP forward',
    description: 'Accept a webhook payload and POST it to an external URL.',
    category: 'Developer',
    apps: ['Webhook', 'HTTP'],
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
    category: 'Operations',
    apps: ['Schedule', 'HTTP'],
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
    category: 'Developer',
    apps: ['Webhook', 'If'],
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
  {
    id: 'lead-capture-dedupe',
    name: 'Website form → clean, dedupe, create CRM lead',
    description: 'Validate a form submission, skip emails already seen, tidy the name, then create a lead and a follow-up task.',
    category: 'Sales',
    apps: ['Form', 'Validate', 'Only new items', 'CRM'],
    minutesSaved: 5,
    graph: flow([
      ['t', 'trigger.form', 'Contact form', { formTitle: 'Talk to sales', fields: [
        { name: 'name', label: 'Full name', type: 'text', required: true },
        { name: 'email', label: 'Work email', type: 'email', required: true },
        { name: 'company', label: 'Company', type: 'text' },
      ] }],
      ['v', 'action.validate', 'Check email', { rules: [{ field: 'email', rule: 'required' }, { field: 'email', rule: 'email' }] }],
      ['d', 'flow.dedupe', 'Skip repeat emails', { dedupeKey: '{{ $json.email | lower }}', rememberDays: 90 }],
      ['n', 'action.format.text', 'Split name', { operation: 'splitName', input: '{{ $json.name }}', targetKey: 'person' }],
      ['l', 'action.crm.createLead', 'Create lead', {
        firstName: '{{ $json.person.firstName }}',
        lastName: '{{ $json.person.lastName || "-" }}',
        email: '{{ $json.email }}',
        companyName: '{{ $json.company }}',
        source: 'website',
      }],
      ['a', 'action.crm.logActivity', 'Call within a day', { kind: 'call', title: 'Call {{ $json.person.firstName }}', leadId: '{{ $json.leadId }}', dueInDays: 1 }],
    ], [['t', 'v'], ['v', 'd', 'valid'], ['d', 'n', 'new'], ['n', 'l'], ['l', 'a']]),
  },
  {
    id: 'big-deal-alert',
    name: 'Big deal won → Slack + thank-you email',
    description: 'When a deal over a threshold is won, format the amount, post to Slack and email the champion.',
    category: 'Sales',
    apps: ['CRM', 'Filter', 'Format number', 'Slack', 'Email'],
    minutesSaved: 4,
    graph: flow([
      ['t', 'trigger.app.event', 'Deal won', { event: 'crm.deal.won' }],
      ['f', 'flow.filter', 'Only big deals', { conditions: [{ field: 'deal.amount', operator: 'gte', value: '{{ $vars.BIG_DEAL_THRESHOLD || 10000 }}' }] }],
      ['m', 'action.format.number', 'Format amount', { operation: 'currency', input: '{{ $json.deal.amount }}', currency: 'USD', decimals: 0, targetKey: 'amountText' }],
      ['s', 'action.msg.slack', 'Celebrate in Slack', { text: ':tada: {{ $json.deal.name }} closed for {{ $json.amountText }}' }, [840, 60]],
      ['e', 'action.msg.sendEmail', 'Thank the champion', { to: '{{ $json.deal.contactEmail }}', subject: 'Thank you!', text: 'Thanks for choosing us — welcome aboard.' }, [840, 220]],
    ], [['t', 'f'], ['f', 'm'], ['m', 's'], ['m', 'e']]),
  },
  {
    id: 'support-triage-ai',
    name: 'AI support triage',
    description: 'Classify incoming tickets with AI and route billing, bugs and sales questions to different channels.',
    category: 'Support',
    apps: ['Webhook', 'AI classify', 'Slack', 'Email'],
    minutesSaved: 3,
    graph: flow([
      ['t', 'trigger.webhook', 'New ticket'],
      ['c', 'ai.chain.classify', 'Classify ticket', { input: '{{ $json.subject }}\n{{ $json.body }}', categories: 'Billing\nBug\nSales' }],
      ['b', 'action.msg.slack', 'Billing channel', { text: 'Billing: {{ $json.subject }}' }, [580, 20]],
      ['g', 'action.msg.slack', 'Bugs channel', { text: 'Bug: {{ $json.subject }}' }, [580, 140]],
      ['s', 'action.msg.sendEmail', 'Forward to sales', { to: 'sales@example.com', subject: 'Lead from support: {{ $json.subject }}', text: '{{ $json.body }}' }, [580, 260]],
    ], [['t', 'c'], ['c', 'b', 'case-0'], ['c', 'g', 'case-1'], ['c', 's', 'case-2']]),
  },
  {
    id: 'rss-digest',
    name: 'Daily RSS digest to Slack',
    description: 'Check a feed every hour, collect new posts, and post one digest once 5 have arrived.',
    category: 'Marketing',
    apps: ['Schedule', 'RSS', 'Digest', 'Slack'],
    minutesSaved: 10,
    graph: flow([
      ['t', 'trigger.schedule', 'Every hour'],
      ['r', 'action.rss.read', 'New posts', { url: 'https://hnrss.org/frontpage', limit: 10, onlyNew: true }],
      ['l', 'action.data.splitOut', 'One item per post', { field: 'items' }],
      ['d', 'action.digest', 'Collect 5 posts', { digestKey: 'posts', value: '• {{ $json.title }} — {{ $json.link }}', releaseCount: 5 }],
      ['s', 'action.msg.slack', 'Post digest', { text: '*Reading list*\n{{ $json.digest.text }}' }],
    ], [['t', 'r'], ['r', 'l'], ['l', 'd'], ['d', 's', 'released']]),
  },
  {
    id: 'form-to-hubspot-slack',
    name: 'Form lead → HubSpot contact + Slack ping',
    description: 'Validate a form lead, create the contact in HubSpot, and tell the sales channel with a link.',
    category: 'Sales',
    apps: ['Form', 'Validate', 'HubSpot', 'Slack'],
    minutesSaved: 6,
    graph: flow([
      ['t', 'trigger.form', 'Contact form', { formTitle: 'Talk to sales', fields: [{ name: 'email', label: 'Work email', type: 'email', required: true }, { name: 'name', label: 'Name', type: 'text' }, { name: 'company', label: 'Company', type: 'text' }] }],
      ['v', 'action.validate', 'Real email?', { rules: [{ field: 'email', rule: 'email' }] }],
      ['h', 'app.hubspot', 'Create HubSpot contact', { operation: 'createContact', params: { email: '{{ $json.email }}', firstname: '{{ $json.name }}', company: '{{ $json.company }}' } }],
      ['s', 'app.slack', 'Ping #sales', { operation: 'postMessage', params: { channel: '#sales', text: ':tada: New lead {{ $json.name }} ({{ $json.company }}) — HubSpot id {{ $json.hubspot.id }}' } }],
    ], [['t', 'v'], ['v', 'h', 'valid'], ['h', 's']]),
  },
  {
    id: 'weekday-standup-digest',
    name: 'Weekday 9:00 standup: open GitHub issues to Slack',
    description: 'Every weekday at 09:00 in your time zone, list open issues and post a short summary.',
    category: 'Engineering',
    apps: ['Schedule', 'GitHub', 'Slack'],
    minutesSaved: 10,
    graph: flow([
      ['t', 'trigger.schedule', 'Weekdays 09:00', { mode: 'daily', time: '09:00', weekdaysOnly: true, timezone: 'UTC' }],
      ['g', 'app.github', 'Open issues', { operation: 'listIssues', params: { owner: 'your-org', repo: 'your-repo', state: 'open', per_page: 10 } }],
      ['s', 'app.slack', 'Post standup', { operation: 'postMessage', params: { channel: '#eng', text: 'Good morning! {{ $json.github | length }} open issues: {{ $json.github | map:\'title\' | join:\', \' }}' } }],
    ]),
  },
  {
    id: 'stripe-refund-alert',
    name: 'Ask-for-approval refund via Stripe',
    description: 'A webhook requests a refund; a manager approves in Holqen, then Stripe refunds and the customer is emailed.',
    category: 'Finance',
    apps: ['Webhook', 'Approval', 'Stripe', 'Resend'],
    minutesSaved: 12,
    graph: flow([
      ['t', 'trigger.webhook', 'Refund requested'],
      ['a', 'human.approval', 'Manager approves', { title: 'Refund {{ $json.amount }} for {{ $json.email }}?' }],
      ['r', 'app.stripe', 'Refund payment', { operation: 'refund', params: { payment_intent: '{{ $json.paymentIntent }}' } }],
      ['e', 'app.resend', 'Email customer', { operation: 'send', params: { from: 'billing@yourco.com', to: '{{ $json.email }}', subject: 'Your refund is on its way', html: '<p>We refunded your payment. It can take 5–10 days to appear.</p>' } }],
    ], [['t', 'a'], ['a', 'r', 'true'], ['r', 'e']]),
  },
  {
    id: 'failure-alerts',
    name: 'Error handler: alert on failed workflows',
    description: 'Pick this as the error workflow in any workflow’s settings to get a Slack alert with the failing step.',
    category: 'Operations',
    apps: ['Error trigger', 'Rate limit', 'Slack'],
    minutesSaved: 15,
    graph: flow([
      ['t', 'trigger.error', 'When a workflow fails'],
      ['r', 'flow.rateLimit', 'Max 5 alerts / 10 min', { limit: 5, windowMinutes: 10, limitKey: '{{ $json.workflow.id }}' }],
      ['s', 'action.msg.slack', 'Alert on-call', { text: ':rotating_light: *{{ $json.workflow.name }}* failed at {{ $json.error.nodeName }}: {{ $json.error.message }}\n{{ $json.execution.url }}' }],
    ], [['t', 'r'], ['r', 's', 'allowed']]),
  },
  {
    id: 'invoice-reminder-dates',
    name: 'Payment reminder with business-day due date',
    description: 'On a webhook from billing, compute a due date 5 business days out and email a friendly reminder.',
    category: 'Finance',
    apps: ['Webhook', 'Format date', 'Format number', 'Email'],
    minutesSaved: 3,
    graph: flow([
      ['t', 'trigger.webhook', 'Invoice created'],
      ['d', 'action.format.date', 'Due in 5 business days', { operation: 'businessDaysAdd', input: '{{ $now }}', amount: 5, targetKey: 'dueAt' }],
      ['f', 'action.format.date', 'Pretty due date', { operation: 'format', input: '{{ $json.dueAt }}', pattern: 'DD MMM YYYY', targetKey: 'dueText' }],
      ['m', 'action.format.number', 'Amount', { operation: 'currency', input: '{{ $json.amount }}', currency: '{{ $json.currency || "USD" }}', targetKey: 'amountText' }],
      ['e', 'action.msg.sendEmail', 'Send reminder', { to: '{{ $json.customerEmail }}', subject: 'Invoice {{ $json.number }} due {{ $json.dueText }}', text: 'Hi! {{ $json.amountText }} is due on {{ $json.dueText }}.' }],
    ]),
  },
  {
    id: 'usage-counter',
    name: 'Count signups per day in Storage',
    description: 'Increment a per-day counter on every signup webhook and post a milestone when it hits 100.',
    category: 'Product',
    apps: ['Webhook', 'Storage', 'If', 'Slack'],
    minutesSaved: 1,
    graph: flow([
      ['t', 'trigger.webhook', 'New signup'],
      ['c', 'action.storage', 'Count today', { operation: 'increment', namespace: 'signups', key: '{{ $today }}', by: 1, ttlMinutes: 10080, targetKey: 'todayCount' }],
      ['i', 'flow.if', 'Milestone?', { conditions: [{ field: 'todayCount', operator: 'equals', value: '100' }] }],
      ['s', 'action.msg.slack', 'Celebrate', { text: '100 signups today! :rocket:' }],
    ], [['t', 'c'], ['c', 'i'], ['i', 's', 'true']]),
  },
  {
    id: 'translate-feedback',
    name: 'Translate & summarize customer feedback',
    description: 'Translate any-language feedback to English, summarize it, and store it in a data table.',
    category: 'Support',
    apps: ['Form', 'AI translate', 'AI summarize', 'Data table'],
    minutesSaved: 6,
    graph: flow([
      ['t', 'trigger.form', 'Feedback form', { formTitle: 'Tell us what you think', fields: [{ name: 'feedback', label: 'Feedback', type: 'textarea', required: true }] }],
      ['tr', 'ai.chain.translate', 'To English', { input: '{{ $json.feedback }}', language: 'English' }],
      ['su', 'ai.chain.summarize', 'Summarize', { input: '{{ $json.translation }}' }],
      ['dt', 'core.dataTable', 'Save', { operation: 'insert' }],
    ]),
  },
  {
    id: 'lookup-routing',
    name: 'Route leads by country with a lookup table',
    description: 'Map the lead’s country to the right regional owner email and notify them.',
    category: 'Sales',
    apps: ['Webhook', 'Lookup table', 'Email'],
    minutesSaved: 2,
    graph: flow([
      ['t', 'trigger.webhook', 'New lead'],
      ['l', 'flow.lookup', 'Owner by country', {
        lookupKey: '{{ $json.country }}',
        table: [
          { key: 'US', value: 'amer@example.com' },
          { key: 'CA', value: 'amer@example.com' },
          { key: 'GB', value: 'emea@example.com' },
          { key: 'DE', value: 'emea@example.com' },
          { key: 'IN', value: 'apac@example.com' },
        ],
        fallback: 'sales@example.com',
        targetKey: 'ownerEmail',
      }],
      ['e', 'action.msg.sendEmail', 'Notify owner', { to: '{{ $json.ownerEmail }}', subject: 'New lead from {{ $json.country }}', text: '{{ $json.name }} <{{ $json.email }}>' }],
    ]),
  },
];
