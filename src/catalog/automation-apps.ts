import { createHash } from 'node:crypto';

/**
 * Declarative app connectors. Every operation is a plain REST/GraphQL call described as data,
 * so adding an integration is adding an entry here — the engine (automation-app-connectors.ts)
 * builds the request, applies auth and parses the response.
 *
 * Placeholders:
 *  - `{param}` in `path` → URL-encoded parameter value (`{param*}` keeps slashes).
 *  - `{cred.field}` / `{cred.field|fallback}` in `baseUrl`, `path`, auth headers/query/body.
 */

export type AppParamType = 'string' | 'text' | 'number' | 'boolean' | 'json' | 'select' | 'list';

export type AppParam = {
  key: string;
  label: string;
  type?: AppParamType;
  required?: boolean;
  placeholder?: string;
  hint?: string;
  options?: string[];
  default?: string | number | boolean;
  /** Where the value goes. Defaults to `body` for writes and `query` for GET/DELETE. */
  in?: 'path' | 'query' | 'body' | 'header' | 'variables' | 'none';
  /** Dot path inside the body/variables (e.g. `properties.email`); `$` merges an object into the root. */
  to?: string;
};

export type AppOperation = {
  key: string;
  name: string;
  description: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  params: AppParam[];
  bodyType?: 'json' | 'form' | 'text';
  /** GraphQL document; params with `in: 'variables'` become variables. */
  graphql?: string;
  constBody?: Record<string, unknown>;
  constQuery?: Record<string, string>;
  headers?: Record<string, string>;
  /** Extra path placeholders derived from params (e.g. an email hash). */
  pathValues?: (values: Record<string, unknown>) => Record<string, string>;
  /** Final say over the request body, after params are applied. */
  build?: (values: Record<string, unknown>, body: Record<string, unknown>) => unknown;
  /** Extracts the useful part of the response when "Simplify output" is on. */
  simplify?: (body: unknown) => unknown;
};

export type AppAuth =
  | { kind: 'none' }
  | { kind: 'bearer'; field?: CredField }
  | { kind: 'basic'; user: string; pass: string }
  | { kind: 'custom'; headers?: Record<string, string>; query?: Record<string, string>; body?: Record<string, string> };

export type CredField = 'apiKey' | 'apiSecret' | 'username' | 'password' | 'baseUrl';

export type AppDefinition = {
  key: string;
  name: string;
  category: string;
  color: string;
  description: string;
  docsUrl?: string;
  baseUrl: string;
  auth: AppAuth;
  /** Labels for the credential fields this app needs (omitted fields are hidden). */
  credential?: Partial<Record<CredField, string>>;
  headers?: Record<string, string>;
  /** Response field that signals failure on HTTP 200 (Slack style `ok: false`). */
  okField?: string;
  operations: AppOperation[];
};

const p = (key: string, label: string, extra: Partial<AppParam> = {}): AppParam => ({ key, label, ...extra });
const req = (key: string, label: string, extra: Partial<AppParam> = {}): AppParam => p(key, label, { required: true, ...extra });
const path = (key: string, label: string, extra: Partial<AppParam> = {}): AppParam => req(key, label, { in: 'path', ...extra });
const q = (key: string, label: string, extra: Partial<AppParam> = {}): AppParam => p(key, label, { in: 'query', ...extra });
const json = (key: string, label: string, extra: Partial<AppParam> = {}): AppParam => p(key, label, { type: 'json', ...extra });
const limit = (key = 'limit', label = 'Limit', def = 25): AppParam => q(key, label, { type: 'number', default: def });

const first = (path: (string | number)[]) => (body: unknown) => {
  let cur: unknown = body;
  for (const k of path) {
    if (cur === null || cur === undefined) return cur;
    cur = (cur as Record<string | number, unknown>)[k];
  }
  return cur;
};

const chatOps = (model: string): AppOperation[] => [
  {
    key: 'chat',
    name: 'Chat completion',
    description: 'Send a prompt and get the model reply.',
    method: 'POST',
    path: '/chat/completions',
    params: [
      req('prompt', 'Prompt', { type: 'text', placeholder: 'Summarize: {{ $json.text }}' }),
      p('system', 'System instructions', { type: 'text' }),
      p('model', 'Model', { default: model }),
      p('temperature', 'Temperature', { type: 'number', default: 0.3 }),
    ],
    build: (v) => ({
      model: v.model || model,
      temperature: v.temperature === undefined || v.temperature === '' ? 0.3 : Number(v.temperature),
      messages: [
        ...(v.system ? [{ role: 'system', content: String(v.system) }] : []),
        { role: 'user', content: String(v.prompt ?? '') },
      ],
    }),
    simplify: first(['choices', 0, 'message', 'content']),
  },
];

const PRIORITY = ['low', 'normal', 'high', 'urgent'];

export const AUTOMATION_APPS: AppDefinition[] = [
  /* ── Communication ─────────────────────────────────────────── */
  {
    key: 'slack',
    name: 'Slack',
    category: 'Communication',
    color: '#4A154B',
    description: 'Post messages, react, look up users and manage channels with a bot token.',
    docsUrl: 'https://api.slack.com/methods',
    baseUrl: 'https://slack.com/api',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Bot token (xoxb-…)' },
    okField: 'ok',
    operations: [
      {
        key: 'postMessage',
        name: 'Send message',
        description: 'Post a message to a channel or DM.',
        method: 'POST',
        path: '/chat.postMessage',
        params: [req('channel', 'Channel ID or #name'), req('text', 'Text', { type: 'text' }), p('thread_ts', 'Reply in thread (ts)')],
        simplify: (b) => ({ ts: (b as { ts?: string }).ts, channel: (b as { channel?: string }).channel }),
      },
      {
        key: 'updateMessage',
        name: 'Update message',
        description: 'Edit a message the bot posted.',
        method: 'POST',
        path: '/chat.update',
        params: [req('channel', 'Channel ID'), req('ts', 'Message ts'), req('text', 'New text', { type: 'text' })],
      },
      {
        key: 'addReaction',
        name: 'Add reaction',
        description: 'React to a message with an emoji.',
        method: 'POST',
        path: '/reactions.add',
        params: [req('channel', 'Channel ID'), req('timestamp', 'Message ts'), req('name', 'Emoji name', { placeholder: 'white_check_mark' })],
      },
      {
        key: 'lookupUser',
        name: 'Find user by email',
        description: 'Look up a Slack user from an email address.',
        method: 'GET',
        path: '/users.lookupByEmail',
        params: [req('email', 'Email', { in: 'query' })],
        simplify: first(['user']),
      },
      {
        key: 'listChannels',
        name: 'List channels',
        description: 'List public channels the bot can see.',
        method: 'GET',
        path: '/conversations.list',
        params: [limit('limit', 'Limit', 100), q('types', 'Types', { default: 'public_channel' })],
        simplify: first(['channels']),
      },
      {
        key: 'createChannel',
        name: 'Create channel',
        description: 'Create a new channel.',
        method: 'POST',
        path: '/conversations.create',
        params: [req('name', 'Name'), p('is_private', 'Private', { type: 'boolean' })],
        simplify: first(['channel']),
      },
      {
        key: 'invite',
        name: 'Invite to channel',
        description: 'Invite users (comma-separated IDs) to a channel.',
        method: 'POST',
        path: '/conversations.invite',
        params: [req('channel', 'Channel ID'), req('users', 'User IDs')],
      },
      {
        key: 'setTopic',
        name: 'Set channel topic',
        description: 'Change a channel topic.',
        method: 'POST',
        path: '/conversations.setTopic',
        params: [req('channel', 'Channel ID'), req('topic', 'Topic')],
      },
    ],
  },
  {
    key: 'teams',
    name: 'Microsoft Teams',
    category: 'Communication',
    color: '#4B53BC',
    description: 'Post to a Teams channel through an incoming webhook.',
    baseUrl: '',
    auth: { kind: 'none' },
    operations: [
      {
        key: 'postMessage',
        name: 'Post to channel',
        description: 'Send a message card to a channel webhook.',
        method: 'POST',
        path: '{webhookUrl*}',
        params: [path('webhookUrl', 'Incoming webhook URL'), req('text', 'Message', { type: 'text' }), p('title', 'Title')],
        build: (v) => ({ title: v.title || undefined, text: String(v.text ?? '') }),
      },
    ],
  },
  {
    key: 'googleChat',
    name: 'Google Chat',
    category: 'Communication',
    color: '#00AC47',
    description: 'Post to a Google Chat space through a webhook.',
    baseUrl: '',
    auth: { kind: 'none' },
    operations: [
      {
        key: 'postMessage',
        name: 'Post to space',
        description: 'Send a text message to a space webhook.',
        method: 'POST',
        path: '{webhookUrl*}',
        params: [path('webhookUrl', 'Space webhook URL'), req('text', 'Message', { type: 'text' })],
      },
    ],
  },
  {
    key: 'mattermost',
    name: 'Mattermost',
    category: 'Communication',
    color: '#1E325C',
    description: 'Post to Mattermost through an incoming webhook.',
    baseUrl: '',
    auth: { kind: 'none' },
    operations: [
      {
        key: 'postMessage',
        name: 'Post message',
        description: 'Send a message to an incoming webhook.',
        method: 'POST',
        path: '{webhookUrl*}',
        params: [path('webhookUrl', 'Webhook URL'), req('text', 'Message', { type: 'text' }), p('channel', 'Channel override'), p('username', 'Username override')],
      },
    ],
  },
  {
    key: 'whatsapp',
    name: 'WhatsApp Business',
    category: 'Communication',
    color: '#25D366',
    description: 'Send WhatsApp messages through the Cloud API.',
    docsUrl: 'https://developers.facebook.com/docs/whatsapp/cloud-api',
    baseUrl: 'https://graph.facebook.com/v19.0',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Permanent access token' },
    operations: [
      {
        key: 'sendText',
        name: 'Send text message',
        description: 'Send a free-form text (within the 24h window).',
        method: 'POST',
        path: '/{phoneNumberId}/messages',
        params: [path('phoneNumberId', 'Phone number ID'), req('to', 'To (E.164)'), req('body', 'Message', { type: 'text' })],
        build: (v) => ({ messaging_product: 'whatsapp', to: v.to, type: 'text', text: { body: v.body } }),
      },
      {
        key: 'sendTemplate',
        name: 'Send template message',
        description: 'Send an approved template (works outside the 24h window).',
        method: 'POST',
        path: '/{phoneNumberId}/messages',
        params: [
          path('phoneNumberId', 'Phone number ID'),
          req('to', 'To (E.164)'),
          req('template', 'Template name'),
          p('language', 'Language code', { default: 'en_US' }),
          json('components', 'Components (JSON)'),
        ],
        build: (v) => ({
          messaging_product: 'whatsapp',
          to: v.to,
          type: 'template',
          template: { name: v.template, language: { code: v.language || 'en_US' }, ...(v.components ? { components: v.components } : {}) },
        }),
      },
    ],
  },
  {
    key: 'twilio',
    name: 'Twilio',
    category: 'Communication',
    color: '#F22F46',
    description: 'Send SMS and WhatsApp messages and place calls.',
    docsUrl: 'https://www.twilio.com/docs/usage/api',
    baseUrl: 'https://api.twilio.com/2010-04-01/Accounts/{cred.username}',
    auth: { kind: 'basic', user: 'username', pass: 'password' },
    credential: { username: 'Account SID', password: 'Auth token' },
    operations: [
      {
        key: 'sendSms',
        name: 'Send SMS',
        description: 'Send a text message.',
        method: 'POST',
        path: '/Messages.json',
        bodyType: 'form',
        params: [req('To', 'To'), req('From', 'From number'), req('Body', 'Message', { type: 'text' })],
        simplify: (b) => ({ sid: (b as { sid?: string }).sid, status: (b as { status?: string }).status }),
      },
      {
        key: 'sendWhatsApp',
        name: 'Send WhatsApp',
        description: 'Send a WhatsApp message via Twilio.',
        method: 'POST',
        path: '/Messages.json',
        bodyType: 'form',
        params: [req('To', 'To (E.164)'), req('From', 'From (E.164)'), req('Body', 'Message', { type: 'text' })],
        build: (_v, body) => ({
          ...body,
          To: String(body.To ?? '').startsWith('whatsapp:') ? body.To : `whatsapp:${body.To}`,
          From: String(body.From ?? '').startsWith('whatsapp:') ? body.From : `whatsapp:${body.From}`,
        }),
      },
      {
        key: 'call',
        name: 'Make a call',
        description: 'Call a number and speak a message.',
        method: 'POST',
        path: '/Calls.json',
        bodyType: 'form',
        params: [req('To', 'To'), req('From', 'From number'), req('say', 'Message to speak', { type: 'text' })],
        build: (v, body) => ({ To: body.To, From: body.From, Twiml: `<Response><Say>${escapeXml(String(v.say ?? ''))}</Say></Response>` }),
      },
      {
        key: 'listMessages',
        name: 'List messages',
        description: 'Recent messages on the account.',
        method: 'GET',
        path: '/Messages.json',
        params: [limit('PageSize', 'Limit', 20), q('To', 'To filter'), q('From', 'From filter')],
        simplify: first(['messages']),
      },
    ],
  },
  {
    key: 'ntfy',
    name: 'ntfy',
    category: 'Communication',
    color: '#317F6F',
    description: 'Push notifications to phones and desktops via ntfy topics.',
    baseUrl: '{cred.baseUrl|https://ntfy.sh}',
    auth: { kind: 'custom', headers: { Authorization: 'Bearer {cred.apiKey}' } },
    credential: { baseUrl: 'Server (default https://ntfy.sh)', apiKey: 'Access token (optional)' },
    operations: [
      {
        key: 'publish',
        name: 'Send notification',
        description: 'Publish a message to a topic.',
        method: 'POST',
        path: '/{topic}',
        bodyType: 'text',
        params: [
          path('topic', 'Topic'),
          req('message', 'Message', { type: 'text', in: 'body' }),
          p('Title', 'Title', { in: 'header' }),
          p('Priority', 'Priority', { in: 'header', type: 'select', options: ['1', '2', '3', '4', '5'] }),
          p('Tags', 'Tags (comma separated)', { in: 'header' }),
          p('Click', 'Click URL', { in: 'header' }),
        ],
      },
    ],
  },
  {
    key: 'pushover',
    name: 'Pushover',
    category: 'Communication',
    color: '#249DF1',
    description: 'Send push notifications with Pushover.',
    baseUrl: 'https://api.pushover.net/1',
    auth: { kind: 'custom', body: { token: '{cred.apiKey}' } },
    credential: { apiKey: 'Application token' },
    operations: [
      {
        key: 'send',
        name: 'Send notification',
        description: 'Push a message to a user or group key.',
        method: 'POST',
        path: '/messages.json',
        bodyType: 'form',
        params: [req('user', 'User / group key'), req('message', 'Message', { type: 'text' }), p('title', 'Title'), p('url', 'URL'), p('priority', 'Priority', { type: 'select', options: ['-2', '-1', '0', '1', '2'] })],
      },
    ],
  },

  /* ── Email ─────────────────────────────────────────────────── */
  {
    key: 'sendgrid',
    name: 'SendGrid',
    category: 'Email',
    color: '#1A82E2',
    description: 'Send transactional email and manage marketing contacts.',
    baseUrl: 'https://api.sendgrid.com/v3',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'API key' },
    operations: [
      {
        key: 'send',
        name: 'Send email',
        description: 'Send a single email.',
        method: 'POST',
        path: '/mail/send',
        params: [req('to', 'To'), req('from', 'From'), req('subject', 'Subject'), p('text', 'Plain text', { type: 'text' }), p('html', 'HTML', { type: 'text' }), p('templateId', 'Dynamic template ID'), json('data', 'Template data (JSON)')],
        build: (v) => ({
          personalizations: [{ to: splitList(v.to).map((email) => ({ email })), ...(v.data ? { dynamic_template_data: v.data } : {}) }],
          from: { email: v.from },
          subject: v.subject,
          ...(v.templateId ? { template_id: v.templateId } : {}),
          content: [
            ...(v.text ? [{ type: 'text/plain', value: String(v.text) }] : []),
            ...(v.html ? [{ type: 'text/html', value: String(v.html) }] : []),
          ].filter(Boolean),
        }),
      },
      {
        key: 'addContact',
        name: 'Add or update contact',
        description: 'Upsert a marketing contact, optionally into lists.',
        method: 'PUT',
        path: '/marketing/contacts',
        params: [req('email', 'Email'), p('first_name', 'First name'), p('last_name', 'Last name'), p('list_ids', 'List IDs', { type: 'list' })],
        build: (v) => ({
          ...(v.list_ids ? { list_ids: v.list_ids } : {}),
          contacts: [{ email: v.email, first_name: v.first_name || undefined, last_name: v.last_name || undefined }],
        }),
      },
    ],
  },
  {
    key: 'mailgun',
    name: 'Mailgun',
    category: 'Email',
    color: '#F06B66',
    description: 'Send email through Mailgun.',
    baseUrl: '{cred.baseUrl|https://api.mailgun.net}/v3',
    auth: { kind: 'basic', user: 'username', pass: 'apiKey' },
    credential: { username: 'Username (api)', apiKey: 'API key', baseUrl: 'Region URL (EU: https://api.eu.mailgun.net)' },
    operations: [
      {
        key: 'send',
        name: 'Send email',
        description: 'Send a message from a verified domain.',
        method: 'POST',
        path: '/{domain}/messages',
        bodyType: 'form',
        params: [path('domain', 'Sending domain'), req('from', 'From'), req('to', 'To'), req('subject', 'Subject'), p('text', 'Text', { type: 'text' }), p('html', 'HTML', { type: 'text' })],
      },
    ],
  },
  {
    key: 'postmark',
    name: 'Postmark',
    category: 'Email',
    color: '#FFDE00',
    description: 'Fast transactional email.',
    baseUrl: 'https://api.postmarkapp.com',
    auth: { kind: 'custom', headers: { 'X-Postmark-Server-Token': '{cred.apiKey}' } },
    credential: { apiKey: 'Server token' },
    operations: [
      {
        key: 'send',
        name: 'Send email',
        description: 'Send a single email.',
        method: 'POST',
        path: '/email',
        params: [req('From', 'From'), req('To', 'To'), req('Subject', 'Subject'), p('TextBody', 'Text', { type: 'text' }), p('HtmlBody', 'HTML', { type: 'text' }), p('MessageStream', 'Stream', { default: 'outbound' })],
      },
    ],
  },
  {
    key: 'resend',
    name: 'Resend',
    category: 'Email',
    color: '#000000',
    description: 'Developer-friendly email API.',
    baseUrl: 'https://api.resend.com',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'API key' },
    operations: [
      {
        key: 'send',
        name: 'Send email',
        description: 'Send an email.',
        method: 'POST',
        path: '/emails',
        params: [req('from', 'From'), req('to', 'To', { type: 'list' }), req('subject', 'Subject'), p('html', 'HTML', { type: 'text' }), p('text', 'Text', { type: 'text' }), p('reply_to', 'Reply to')],
      },
    ],
  },
  {
    key: 'brevo',
    name: 'Brevo',
    category: 'Email',
    color: '#0B996E',
    description: 'Transactional email and contact lists (formerly Sendinblue).',
    baseUrl: 'https://api.brevo.com/v3',
    auth: { kind: 'custom', headers: { 'api-key': '{cred.apiKey}' } },
    credential: { apiKey: 'API key' },
    operations: [
      {
        key: 'send',
        name: 'Send email',
        description: 'Send a transactional email.',
        method: 'POST',
        path: '/smtp/email',
        params: [req('senderEmail', 'From email'), p('senderName', 'From name'), req('to', 'To'), req('subject', 'Subject'), req('htmlContent', 'HTML', { type: 'text' })],
        build: (v) => ({
          sender: { email: v.senderEmail, name: v.senderName || undefined },
          to: splitList(v.to).map((email) => ({ email })),
          subject: v.subject,
          htmlContent: v.htmlContent,
        }),
      },
      {
        key: 'createContact',
        name: 'Create or update contact',
        description: 'Upsert a contact into lists.',
        method: 'POST',
        path: '/contacts',
        params: [req('email', 'Email'), json('attributes', 'Attributes (JSON)'), p('listIds', 'List IDs', { type: 'list' })],
        build: (v) => ({ email: v.email, attributes: v.attributes ?? undefined, listIds: Array.isArray(v.listIds) ? v.listIds.map(Number) : undefined, updateEnabled: true }),
      },
    ],
  },
  {
    key: 'mailchimp',
    name: 'Mailchimp',
    category: 'Email',
    color: '#FFE01B',
    description: 'Manage audience members and tags.',
    baseUrl: '{cred.baseUrl}/3.0',
    auth: { kind: 'basic', user: 'username', pass: 'apiKey' },
    credential: { apiKey: 'API key', username: 'Any username', baseUrl: 'API URL, e.g. https://us21.api.mailchimp.com' },
    operations: [
      {
        key: 'addMember',
        name: 'Add or update member',
        description: 'Subscribe someone to an audience.',
        method: 'PUT',
        path: '/lists/{listId}/members/{emailHash}',
        pathValues: (v) => ({ emailHash: md5(String(v.email_address ?? '').trim().toLowerCase()) }),
        params: [
          path('listId', 'Audience ID'),
          req('email_address', 'Email'),
          p('status_if_new', 'Status', { type: 'select', options: ['subscribed', 'pending', 'unsubscribed'], default: 'subscribed' }),
          json('merge_fields', 'Merge fields (JSON)', { placeholder: '{"FNAME":"Ada"}' }),
          p('tags', 'Tags', { type: 'list' }),
        ],
      },
      {
        key: 'getMember',
        name: 'Get member',
        description: 'Look up an audience member by email.',
        method: 'GET',
        path: '/lists/{listId}/members/{emailHash}',
        pathValues: (v) => ({ emailHash: md5(String(v.email_address ?? '').trim().toLowerCase()) }),
        params: [path('listId', 'Audience ID'), req('email_address', 'Email', { in: 'none' })],
      },
    ],
  },

  /* ── Productivity & docs ───────────────────────────────────── */
  {
    key: 'notion',
    name: 'Notion',
    category: 'Productivity',
    color: '#000000',
    description: 'Create and query database pages, append content, search.',
    docsUrl: 'https://developers.notion.com/reference',
    baseUrl: 'https://api.notion.com/v1',
    auth: { kind: 'bearer' },
    headers: { 'Notion-Version': '2022-06-28' },
    credential: { apiKey: 'Integration secret' },
    operations: [
      {
        key: 'createPage',
        name: 'Create database page',
        description: 'Add a row to a Notion database.',
        method: 'POST',
        path: '/pages',
        params: [
          req('databaseId', 'Database ID', { to: 'parent.database_id' }),
          p('title', 'Title', { hint: 'Fills the "Name" title property.' }),
          p('titleProperty', 'Title property name', { default: 'Name' }),
          json('properties', 'Other properties (Notion JSON)'),
          p('content', 'Page content', { type: 'text' }),
        ],
        build: (v) => ({
          parent: { database_id: v.databaseId },
          properties: {
            ...((v.properties as Record<string, unknown>) ?? {}),
            ...(v.title ? { [String(v.titleProperty || 'Name')]: { title: [{ text: { content: String(v.title) } }] } } : {}),
          },
          ...(v.content ? { children: paragraphs(String(v.content)) } : {}),
        }),
      },
      {
        key: 'queryDatabase',
        name: 'Query database',
        description: 'List rows with an optional filter and sort.',
        method: 'POST',
        path: '/databases/{databaseId}/query',
        params: [path('databaseId', 'Database ID'), json('filter', 'Filter (Notion JSON)'), json('sorts', 'Sorts (JSON)'), p('page_size', 'Limit', { type: 'number', default: 25 })],
        simplify: first(['results']),
      },
      { key: 'getPage', name: 'Get page', description: 'Read a page and its properties.', method: 'GET', path: '/pages/{pageId}', params: [path('pageId', 'Page ID')] },
      {
        key: 'updatePage',
        name: 'Update page',
        description: 'Change properties or archive a page.',
        method: 'PATCH',
        path: '/pages/{pageId}',
        params: [path('pageId', 'Page ID'), json('properties', 'Properties (Notion JSON)'), p('archived', 'Archive', { type: 'boolean' })],
      },
      {
        key: 'appendText',
        name: 'Append text to page',
        description: 'Add paragraphs to the end of a page.',
        method: 'PATCH',
        path: '/blocks/{pageId}/children',
        params: [path('pageId', 'Page or block ID'), req('content', 'Text', { type: 'text' })],
        build: (v) => ({ children: paragraphs(String(v.content ?? '')) }),
      },
      {
        key: 'search',
        name: 'Search',
        description: 'Search pages and databases shared with the integration.',
        method: 'POST',
        path: '/search',
        params: [p('query', 'Query'), p('page_size', 'Limit', { type: 'number', default: 10 })],
        simplify: first(['results']),
      },
    ],
  },
  {
    key: 'airtable',
    name: 'Airtable',
    category: 'Productivity',
    color: '#18BFFF',
    description: 'Create, find, update and delete records.',
    docsUrl: 'https://airtable.com/developers/web/api',
    baseUrl: 'https://api.airtable.com/v0',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Personal access token' },
    operations: [
      {
        key: 'list',
        name: 'Search records',
        description: 'List records, optionally filtered by formula.',
        method: 'GET',
        path: '/{baseId}/{table}',
        params: [path('baseId', 'Base ID'), path('table', 'Table name or ID'), q('filterByFormula', 'Formula', { placeholder: "{Email}='{{ $json.email }}'" }), q('view', 'View'), limit('maxRecords', 'Max records', 50)],
        simplify: first(['records']),
      },
      { key: 'get', name: 'Get record', description: 'Read one record.', method: 'GET', path: '/{baseId}/{table}/{recordId}', params: [path('baseId', 'Base ID'), path('table', 'Table'), path('recordId', 'Record ID')] },
      {
        key: 'create',
        name: 'Create record',
        description: 'Add a record.',
        method: 'POST',
        path: '/{baseId}/{table}',
        params: [path('baseId', 'Base ID'), path('table', 'Table'), json('fields', 'Fields (JSON)', { required: true, placeholder: '{"Name":"{{ $json.name }}"}' }), p('typecast', 'Typecast values', { type: 'boolean', default: true })],
      },
      {
        key: 'update',
        name: 'Update record',
        description: 'Change fields on a record.',
        method: 'PATCH',
        path: '/{baseId}/{table}/{recordId}',
        params: [path('baseId', 'Base ID'), path('table', 'Table'), path('recordId', 'Record ID'), json('fields', 'Fields (JSON)', { required: true }), p('typecast', 'Typecast values', { type: 'boolean', default: true })],
      },
      {
        key: 'upsert',
        name: 'Create or update record',
        description: 'Match on a field and update, or create if missing.',
        method: 'PATCH',
        path: '/{baseId}/{table}',
        params: [path('baseId', 'Base ID'), path('table', 'Table'), req('mergeOn', 'Match on field', { placeholder: 'Email' }), json('fields', 'Fields (JSON)', { required: true })],
        build: (v) => ({ performUpsert: { fieldsToMergeOn: splitList(v.mergeOn) }, typecast: true, records: [{ fields: v.fields }] }),
        simplify: first(['records', 0]),
      },
      { key: 'delete', name: 'Delete record', description: 'Remove a record.', method: 'DELETE', path: '/{baseId}/{table}/{recordId}', params: [path('baseId', 'Base ID'), path('table', 'Table'), path('recordId', 'Record ID')] },
    ],
  },
  {
    key: 'googleSheets',
    name: 'Google Sheets',
    category: 'Productivity',
    color: '#0F9D58',
    description: 'Append, read, update and clear spreadsheet ranges.',
    docsUrl: 'https://developers.google.com/sheets/api/reference/rest',
    baseUrl: 'https://sheets.googleapis.com/v4/spreadsheets',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'OAuth access token' },
    operations: [
      {
        key: 'append',
        name: 'Append row',
        description: 'Add a row after the last row of a range.',
        method: 'POST',
        path: '/{spreadsheetId}/values/{range}:append',
        constQuery: { valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS' },
        params: [path('spreadsheetId', 'Spreadsheet ID'), path('range', 'Sheet / range', { default: 'Sheet1!A1' }), req('values', 'Row values', { type: 'list', hint: 'Comma separated, or a JSON array.' })],
        build: (v) => ({ values: [toArray(v.values)] }),
      },
      { key: 'read', name: 'Read range', description: 'Get cell values.', method: 'GET', path: '/{spreadsheetId}/values/{range}', params: [path('spreadsheetId', 'Spreadsheet ID'), path('range', 'Range', { default: 'Sheet1!A1:Z100' })], simplify: (b) => rowsToObjects((b as { values?: unknown[][] }).values) },
      {
        key: 'update',
        name: 'Update range',
        description: 'Overwrite a range with values.',
        method: 'PUT',
        path: '/{spreadsheetId}/values/{range}',
        constQuery: { valueInputOption: 'USER_ENTERED' },
        params: [path('spreadsheetId', 'Spreadsheet ID'), path('range', 'Range'), req('values', 'Values (JSON 2D array or comma list)', { type: 'json' })],
        build: (v) => ({ values: Array.isArray(v.values) && Array.isArray(v.values[0]) ? v.values : [toArray(v.values)] }),
      },
      { key: 'clear', name: 'Clear range', description: 'Clear values in a range.', method: 'POST', path: '/{spreadsheetId}/values/{range}:clear', params: [path('spreadsheetId', 'Spreadsheet ID'), path('range', 'Range')] },
      { key: 'info', name: 'Get spreadsheet', description: 'Title, sheets and metadata.', method: 'GET', path: '/{spreadsheetId}', params: [path('spreadsheetId', 'Spreadsheet ID')] },
    ],
  },
  {
    key: 'googleCalendar',
    name: 'Google Calendar',
    category: 'Productivity',
    color: '#4285F4',
    description: 'Create and list calendar events.',
    baseUrl: 'https://www.googleapis.com/calendar/v3',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'OAuth access token' },
    operations: [
      {
        key: 'createEvent',
        name: 'Create event',
        description: 'Add an event, optionally inviting attendees.',
        method: 'POST',
        path: '/calendars/{calendarId}/events',
        params: [path('calendarId', 'Calendar ID', { default: 'primary' }), req('summary', 'Title'), p('description', 'Description', { type: 'text' }), req('start', 'Start (ISO)'), req('end', 'End (ISO)'), p('attendees', 'Attendee emails', { type: 'list' }), p('location', 'Location')],
        build: (v) => ({
          summary: v.summary,
          description: v.description || undefined,
          location: v.location || undefined,
          start: { dateTime: v.start },
          end: { dateTime: v.end },
          attendees: toArray(v.attendees).map((email) => ({ email })),
        }),
      },
      {
        key: 'listEvents',
        name: 'List upcoming events',
        description: 'Upcoming events, soonest first.',
        method: 'GET',
        path: '/calendars/{calendarId}/events',
        constQuery: { singleEvents: 'true', orderBy: 'startTime' },
        params: [path('calendarId', 'Calendar ID', { default: 'primary' }), q('timeMin', 'From (ISO)', { placeholder: '{{ $now }}' }), q('q', 'Search'), limit('maxResults', 'Limit', 10)],
        simplify: first(['items']),
      },
      { key: 'deleteEvent', name: 'Delete event', description: 'Cancel an event.', method: 'DELETE', path: '/calendars/{calendarId}/events/{eventId}', params: [path('calendarId', 'Calendar ID', { default: 'primary' }), path('eventId', 'Event ID')] },
    ],
  },
  {
    key: 'gmail',
    name: 'Gmail',
    category: 'Email',
    color: '#EA4335',
    description: 'Send email and search the mailbox.',
    baseUrl: 'https://gmail.googleapis.com/gmail/v1/users/me',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'OAuth access token' },
    operations: [
      {
        key: 'send',
        name: 'Send email',
        description: 'Send from the connected account.',
        method: 'POST',
        path: '/messages/send',
        params: [req('to', 'To'), req('subject', 'Subject'), req('body', 'Body', { type: 'text' }), p('html', 'Body is HTML', { type: 'boolean' }), p('cc', 'Cc')],
        build: (v) => ({ raw: rawEmail(v) }),
      },
      { key: 'search', name: 'Search messages', description: 'Find message IDs with Gmail search syntax.', method: 'GET', path: '/messages', params: [q('q', 'Query', { placeholder: 'from:billing is:unread' }), limit('maxResults', 'Limit', 10)], simplify: first(['messages']) },
      { key: 'get', name: 'Get message', description: 'Read a message by ID.', method: 'GET', path: '/messages/{id}', constQuery: { format: 'metadata' }, params: [path('id', 'Message ID')] },
    ],
  },
  {
    key: 'googleDrive',
    name: 'Google Drive',
    category: 'Productivity',
    color: '#1FA463',
    description: 'Search files and folders.',
    baseUrl: 'https://www.googleapis.com/drive/v3',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'OAuth access token' },
    operations: [
      { key: 'search', name: 'Search files', description: 'Find files with a Drive query.', method: 'GET', path: '/files', params: [q('q', 'Query', { placeholder: "name contains 'invoice'" }), limit('pageSize', 'Limit', 20), q('fields', 'Fields', { default: 'files(id,name,mimeType,webViewLink,modifiedTime)' })], simplify: first(['files']) },
      {
        key: 'createFolder',
        name: 'Create folder',
        description: 'Create a folder, optionally inside another.',
        method: 'POST',
        path: '/files',
        params: [req('name', 'Name'), p('parent', 'Parent folder ID')],
        build: (v) => ({ name: v.name, mimeType: 'application/vnd.google-apps.folder', ...(v.parent ? { parents: [v.parent] } : {}) }),
      },
    ],
  },
  {
    key: 'dropbox',
    name: 'Dropbox',
    category: 'Productivity',
    color: '#0061FF',
    description: 'List folders, create folders and share links.',
    baseUrl: 'https://api.dropboxapi.com/2',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Access token' },
    operations: [
      { key: 'list', name: 'List folder', description: 'Files in a folder.', method: 'POST', path: '/files/list_folder', params: [p('path', 'Folder path', { default: '' })], simplify: first(['entries']) },
      { key: 'createFolder', name: 'Create folder', description: 'Create a folder.', method: 'POST', path: '/files/create_folder_v2', params: [req('path', 'Path', { placeholder: '/Clients/{{ $json.company }}' }), p('autorename', 'Auto-rename', { type: 'boolean' })] },
      { key: 'share', name: 'Create share link', description: 'Get a shareable link.', method: 'POST', path: '/sharing/create_shared_link_with_settings', params: [req('path', 'Path')], simplify: first(['url']) },
    ],
  },
  {
    key: 'coda',
    name: 'Coda',
    category: 'Productivity',
    color: '#F46A54',
    description: 'Insert rows into Coda tables.',
    baseUrl: 'https://coda.io/apis/v1',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'API token' },
    operations: [
      {
        key: 'insertRow',
        name: 'Insert row',
        description: 'Insert (or upsert by key columns) a row.',
        method: 'POST',
        path: '/docs/{docId}/tables/{tableId}/rows',
        params: [path('docId', 'Doc ID'), path('tableId', 'Table ID or name'), json('row', 'Row (JSON column → value)', { required: true }), p('keyColumns', 'Key columns', { type: 'list' })],
        build: (v) => ({
          rows: [{ cells: Object.entries((v.row as Record<string, unknown>) ?? {}).map(([column, value]) => ({ column, value })) }],
          ...(Array.isArray(v.keyColumns) && v.keyColumns.length ? { keyColumns: v.keyColumns } : {}),
        }),
      },
      { key: 'listRows', name: 'List rows', description: 'Rows of a table.', method: 'GET', path: '/docs/{docId}/tables/{tableId}/rows', constQuery: { useColumnNames: 'true' }, params: [path('docId', 'Doc ID'), path('tableId', 'Table'), q('query', 'Filter', { placeholder: '"Status":"Open"' }), limit('limit', 'Limit', 50)], simplify: first(['items']) },
    ],
  },

  /* ── Project management ────────────────────────────────────── */
  {
    key: 'github',
    name: 'GitHub',
    category: 'Developer',
    color: '#181717',
    description: 'Issues, comments, releases, pull requests and Actions.',
    docsUrl: 'https://docs.github.com/rest',
    baseUrl: 'https://api.github.com',
    auth: { kind: 'bearer' },
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Holqen-Automations' },
    credential: { apiKey: 'Personal access token' },
    operations: [
      {
        key: 'createIssue',
        name: 'Create issue',
        description: 'Open an issue in a repository.',
        method: 'POST',
        path: '/repos/{owner}/{repo}/issues',
        params: [path('owner', 'Owner'), path('repo', 'Repository'), req('title', 'Title'), p('body', 'Body', { type: 'text' }), p('labels', 'Labels', { type: 'list' }), p('assignees', 'Assignees', { type: 'list' })],
        simplify: (b) => pick(b, ['number', 'html_url', 'title', 'state']),
      },
      {
        key: 'updateIssue',
        name: 'Update issue',
        description: 'Edit title, body or state.',
        method: 'PATCH',
        path: '/repos/{owner}/{repo}/issues/{number}',
        params: [path('owner', 'Owner'), path('repo', 'Repository'), path('number', 'Issue number'), p('title', 'Title'), p('body', 'Body', { type: 'text' }), p('state', 'State', { type: 'select', options: ['open', 'closed'] })],
      },
      { key: 'comment', name: 'Comment on issue / PR', description: 'Add a comment.', method: 'POST', path: '/repos/{owner}/{repo}/issues/{number}/comments', params: [path('owner', 'Owner'), path('repo', 'Repository'), path('number', 'Issue / PR number'), req('body', 'Comment', { type: 'text' })] },
      { key: 'getIssue', name: 'Get issue', description: 'Read an issue.', method: 'GET', path: '/repos/{owner}/{repo}/issues/{number}', params: [path('owner', 'Owner'), path('repo', 'Repository'), path('number', 'Issue number')] },
      { key: 'listIssues', name: 'List issues', description: 'Issues in a repository.', method: 'GET', path: '/repos/{owner}/{repo}/issues', params: [path('owner', 'Owner'), path('repo', 'Repository'), q('state', 'State', { type: 'select', options: ['open', 'closed', 'all'], default: 'open' }), q('labels', 'Labels'), limit('per_page', 'Limit', 30)] },
      { key: 'listPulls', name: 'List pull requests', description: 'Pull requests in a repository.', method: 'GET', path: '/repos/{owner}/{repo}/pulls', params: [path('owner', 'Owner'), path('repo', 'Repository'), q('state', 'State', { type: 'select', options: ['open', 'closed', 'all'], default: 'open' }), limit('per_page', 'Limit', 30)] },
      { key: 'getRepo', name: 'Get repository', description: 'Stars, forks, topics and more.', method: 'GET', path: '/repos/{owner}/{repo}', params: [path('owner', 'Owner'), path('repo', 'Repository')] },
      {
        key: 'createRelease',
        name: 'Create release',
        description: 'Publish a release for a tag.',
        method: 'POST',
        path: '/repos/{owner}/{repo}/releases',
        params: [path('owner', 'Owner'), path('repo', 'Repository'), req('tag_name', 'Tag'), p('name', 'Name'), p('body', 'Notes', { type: 'text' }), p('draft', 'Draft', { type: 'boolean' }), p('prerelease', 'Pre-release', { type: 'boolean' })],
      },
      {
        key: 'dispatch',
        name: 'Run Actions workflow',
        description: 'Trigger a workflow_dispatch run.',
        method: 'POST',
        path: '/repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches',
        params: [path('owner', 'Owner'), path('repo', 'Repository'), path('workflow', 'Workflow file or ID', { placeholder: 'deploy.yml' }), req('ref', 'Branch', { default: 'main' }), json('inputs', 'Inputs (JSON)')],
      },
      { key: 'getFile', name: 'Get file contents', description: 'Read a file (base64 content).', method: 'GET', path: '/repos/{owner}/{repo}/contents/{filePath*}', params: [path('owner', 'Owner'), path('repo', 'Repository'), path('filePath', 'File path'), q('ref', 'Branch / ref')], simplify: (b) => ({ ...pick(b, ['path', 'sha', 'size', 'html_url']), text: decodeBase64((b as { content?: string }).content) }) },
      { key: 'getUser', name: 'Get user', description: 'Public profile of a user.', method: 'GET', path: '/users/{username}', params: [path('username', 'Username')] },
    ],
  },
  {
    key: 'gitlab',
    name: 'GitLab',
    category: 'Developer',
    color: '#FC6D26',
    description: 'Issues, notes, merge requests and pipelines.',
    baseUrl: '{cred.baseUrl|https://gitlab.com}/api/v4',
    auth: { kind: 'custom', headers: { 'PRIVATE-TOKEN': '{cred.apiKey}' } },
    credential: { apiKey: 'Access token', baseUrl: 'Instance URL (default https://gitlab.com)' },
    operations: [
      { key: 'createIssue', name: 'Create issue', description: 'Open an issue.', method: 'POST', path: '/projects/{projectId}/issues', params: [path('projectId', 'Project ID or path'), req('title', 'Title'), p('description', 'Description', { type: 'text' }), p('labels', 'Labels (comma separated)')] },
      { key: 'comment', name: 'Comment on issue', description: 'Add a note to an issue.', method: 'POST', path: '/projects/{projectId}/issues/{iid}/notes', params: [path('projectId', 'Project'), path('iid', 'Issue IID'), req('body', 'Comment', { type: 'text' })] },
      { key: 'listIssues', name: 'List issues', description: 'Issues in a project.', method: 'GET', path: '/projects/{projectId}/issues', params: [path('projectId', 'Project'), q('state', 'State', { type: 'select', options: ['opened', 'closed', 'all'], default: 'opened' }), limit('per_page', 'Limit', 20)] },
      { key: 'listMergeRequests', name: 'List merge requests', description: 'Merge requests in a project.', method: 'GET', path: '/projects/{projectId}/merge_requests', params: [path('projectId', 'Project'), q('state', 'State', { type: 'select', options: ['opened', 'merged', 'closed', 'all'], default: 'opened' }), limit('per_page', 'Limit', 20)] },
      { key: 'runPipeline', name: 'Run pipeline', description: 'Start a pipeline on a ref.', method: 'POST', path: '/projects/{projectId}/pipeline', params: [path('projectId', 'Project'), req('ref', 'Branch', { in: 'query', default: 'main' })] },
    ],
  },
  {
    key: 'jira',
    name: 'Jira',
    category: 'Project management',
    color: '#0052CC',
    description: 'Create issues, comment, transition and search with JQL.',
    docsUrl: 'https://developer.atlassian.com/cloud/jira/platform/rest/v3',
    baseUrl: '{cred.baseUrl}/rest/api/3',
    auth: { kind: 'basic', user: 'username', pass: 'apiKey' },
    credential: { baseUrl: 'Site URL, e.g. https://acme.atlassian.net', username: 'Account email', apiKey: 'API token' },
    operations: [
      {
        key: 'createIssue',
        name: 'Create issue',
        description: 'Create an issue in a project.',
        method: 'POST',
        path: '/issue',
        params: [req('project', 'Project key'), req('summary', 'Summary'), p('issueType', 'Issue type', { default: 'Task' }), p('description', 'Description', { type: 'text' }), p('labels', 'Labels', { type: 'list' }), p('priority', 'Priority name')],
        build: (v) => ({
          fields: {
            project: { key: v.project },
            summary: v.summary,
            issuetype: { name: v.issueType || 'Task' },
            ...(v.description ? { description: adf(String(v.description)) } : {}),
            ...(Array.isArray(v.labels) && v.labels.length ? { labels: v.labels } : {}),
            ...(v.priority ? { priority: { name: v.priority } } : {}),
          },
        }),
        simplify: (b) => pick(b, ['id', 'key', 'self']),
      },
      { key: 'comment', name: 'Add comment', description: 'Comment on an issue.', method: 'POST', path: '/issue/{issueKey}/comment', params: [path('issueKey', 'Issue key'), req('body', 'Comment', { type: 'text' })], build: (v) => ({ body: adf(String(v.body ?? '')) }) },
      { key: 'getIssue', name: 'Get issue', description: 'Read an issue.', method: 'GET', path: '/issue/{issueKey}', params: [path('issueKey', 'Issue key')] },
      { key: 'search', name: 'Search (JQL)', description: 'Find issues with JQL.', method: 'GET', path: '/search', params: [req('jql', 'JQL', { in: 'query', placeholder: 'project = OPS AND status = "To Do"' }), limit('maxResults', 'Limit', 25)], simplify: first(['issues']) },
      { key: 'transition', name: 'Transition issue', description: 'Move an issue to another status.', method: 'POST', path: '/issue/{issueKey}/transitions', params: [path('issueKey', 'Issue key'), req('transitionId', 'Transition ID', { to: 'transition.id' })] },
    ],
  },
  {
    key: 'linear',
    name: 'Linear',
    category: 'Project management',
    color: '#5E6AD2',
    description: 'Create issues, comment and list teams.',
    baseUrl: 'https://api.linear.app',
    auth: { kind: 'custom', headers: { Authorization: '{cred.apiKey}' } },
    credential: { apiKey: 'Personal API key' },
    operations: [
      {
        key: 'createIssue',
        name: 'Create issue',
        description: 'Create an issue in a team.',
        method: 'POST',
        path: '/graphql',
        graphql: 'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url title } } }',
        params: [req('teamId', 'Team ID', { in: 'variables', to: 'input.teamId' }), req('title', 'Title', { in: 'variables', to: 'input.title' }), p('description', 'Description', { type: 'text', in: 'variables', to: 'input.description' }), p('priority', 'Priority (0–4)', { type: 'number', in: 'variables', to: 'input.priority' })],
        simplify: first(['data', 'issueCreate', 'issue']),
      },
      {
        key: 'comment',
        name: 'Comment on issue',
        description: 'Add a comment to an issue.',
        method: 'POST',
        path: '/graphql',
        graphql: 'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url } } }',
        params: [req('issueId', 'Issue ID', { in: 'variables', to: 'input.issueId' }), req('body', 'Comment', { type: 'text', in: 'variables', to: 'input.body' })],
        simplify: first(['data', 'commentCreate', 'comment']),
      },
      { key: 'listTeams', name: 'List teams', description: 'Teams with their IDs.', method: 'POST', path: '/graphql', graphql: '{ teams { nodes { id name key } } }', params: [], simplify: first(['data', 'teams', 'nodes']) },
    ],
  },
  {
    key: 'asana',
    name: 'Asana',
    category: 'Project management',
    color: '#F06A6A',
    description: 'Create, update and comment on tasks.',
    baseUrl: 'https://app.asana.com/api/1.0',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Personal access token' },
    operations: [
      {
        key: 'createTask',
        name: 'Create task',
        description: 'Add a task to a project.',
        method: 'POST',
        path: '/tasks',
        params: [req('name', 'Name', { to: 'data.name' }), p('notes', 'Notes', { type: 'text', to: 'data.notes' }), req('projects', 'Project IDs', { type: 'list', to: 'data.projects' }), p('assignee', 'Assignee (email or gid)', { to: 'data.assignee' }), p('due_on', 'Due date (YYYY-MM-DD)', { to: 'data.due_on' })],
        simplify: first(['data']),
      },
      { key: 'updateTask', name: 'Update task', description: 'Rename or complete a task.', method: 'PUT', path: '/tasks/{taskId}', params: [path('taskId', 'Task ID'), p('name', 'Name', { to: 'data.name' }), p('completed', 'Completed', { type: 'boolean', to: 'data.completed' })], simplify: first(['data']) },
      { key: 'comment', name: 'Comment on task', description: 'Add a story to a task.', method: 'POST', path: '/tasks/{taskId}/stories', params: [path('taskId', 'Task ID'), req('text', 'Comment', { type: 'text', to: 'data.text' })] },
      { key: 'listTasks', name: 'List project tasks', description: 'Tasks in a project.', method: 'GET', path: '/tasks', params: [req('project', 'Project ID', { in: 'query' }), q('opt_fields', 'Fields', { default: 'name,completed,due_on,assignee.name' }), limit('limit', 'Limit', 50)], simplify: first(['data']) },
    ],
  },
  {
    key: 'trello',
    name: 'Trello',
    category: 'Project management',
    color: '#0079BF',
    description: 'Create, move and comment on cards.',
    baseUrl: 'https://api.trello.com/1',
    auth: { kind: 'custom', query: { key: '{cred.apiKey}', token: '{cred.apiSecret}' } },
    credential: { apiKey: 'API key', apiSecret: 'Token' },
    operations: [
      { key: 'createCard', name: 'Create card', description: 'Add a card to a list.', method: 'POST', path: '/cards', params: [req('idList', 'List ID', { in: 'query' }), req('name', 'Name', { in: 'query' }), p('desc', 'Description', { in: 'query', type: 'text' }), p('due', 'Due (ISO)', { in: 'query' })], simplify: (b) => pick(b, ['id', 'shortUrl', 'name']) },
      { key: 'moveCard', name: 'Move card', description: 'Move a card to another list.', method: 'PUT', path: '/cards/{cardId}', params: [path('cardId', 'Card ID'), req('idList', 'Target list ID', { in: 'query' })] },
      { key: 'comment', name: 'Comment on card', description: 'Add a comment.', method: 'POST', path: '/cards/{cardId}/actions/comments', params: [path('cardId', 'Card ID'), req('text', 'Comment', { in: 'query', type: 'text' })] },
      { key: 'lists', name: 'Get board lists', description: 'Lists on a board with IDs.', method: 'GET', path: '/boards/{boardId}/lists', params: [path('boardId', 'Board ID')] },
    ],
  },
  {
    key: 'clickup',
    name: 'ClickUp',
    category: 'Project management',
    color: '#7B68EE',
    description: 'Create and update tasks and comments.',
    baseUrl: 'https://api.clickup.com/api/v2',
    auth: { kind: 'custom', headers: { Authorization: '{cred.apiKey}' } },
    credential: { apiKey: 'Personal API token' },
    operations: [
      { key: 'createTask', name: 'Create task', description: 'Add a task to a list.', method: 'POST', path: '/list/{listId}/task', params: [path('listId', 'List ID'), req('name', 'Name'), p('description', 'Description', { type: 'text' }), p('status', 'Status'), p('priority', 'Priority (1 urgent – 4 low)', { type: 'number' })] },
      { key: 'updateTask', name: 'Update task', description: 'Change status or name.', method: 'PUT', path: '/task/{taskId}', params: [path('taskId', 'Task ID'), p('name', 'Name'), p('status', 'Status')] },
      { key: 'comment', name: 'Comment on task', description: 'Add a comment.', method: 'POST', path: '/task/{taskId}/comment', params: [path('taskId', 'Task ID'), req('comment_text', 'Comment', { type: 'text' })] },
    ],
  },
  {
    key: 'todoist',
    name: 'Todoist',
    category: 'Project management',
    color: '#E44332',
    description: 'Create, list and close tasks.',
    baseUrl: 'https://api.todoist.com/rest/v2',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'API token' },
    operations: [
      { key: 'createTask', name: 'Create task', description: 'Add a task with natural-language due date.', method: 'POST', path: '/tasks', params: [req('content', 'Task'), p('description', 'Description', { type: 'text' }), p('due_string', 'Due', { placeholder: 'tomorrow 9am' }), p('priority', 'Priority (1–4)', { type: 'number' }), p('project_id', 'Project ID')] },
      { key: 'listTasks', name: 'List tasks', description: 'Active tasks, optionally filtered.', method: 'GET', path: '/tasks', params: [q('filter', 'Filter', { placeholder: 'today | overdue' })] },
      { key: 'closeTask', name: 'Complete task', description: 'Mark a task done.', method: 'POST', path: '/tasks/{taskId}/close', params: [path('taskId', 'Task ID')] },
    ],
  },
  {
    key: 'monday',
    name: 'monday.com',
    category: 'Project management',
    color: '#FF3D57',
    description: 'Create board items with column values.',
    baseUrl: 'https://api.monday.com',
    auth: { kind: 'custom', headers: { Authorization: '{cred.apiKey}' } },
    credential: { apiKey: 'API token' },
    operations: [
      {
        key: 'createItem',
        name: 'Create item',
        description: 'Add an item to a board.',
        method: 'POST',
        path: '/v2',
        graphql: 'mutation($board: ID!, $name: String!, $cols: JSON) { create_item(board_id: $board, item_name: $name, column_values: $cols) { id name } }',
        params: [req('board', 'Board ID', { in: 'variables' }), req('name', 'Item name', { in: 'variables' }), json('cols', 'Column values (JSON)', { in: 'variables' })],
        build: (v, body) => ({ ...body, variables: { board: String(v.board), name: v.name, cols: v.cols ? JSON.stringify(v.cols) : undefined } }),
        simplify: first(['data', 'create_item']),
      },
    ],
  },

  /* ── CRM & sales ───────────────────────────────────────────── */
  {
    key: 'hubspot',
    name: 'HubSpot',
    category: 'CRM',
    color: '#FF7A59',
    description: 'Contacts, companies and deals.',
    docsUrl: 'https://developers.hubspot.com/docs/api/crm',
    baseUrl: 'https://api.hubapi.com/crm/v3/objects',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Private app token' },
    operations: [
      {
        key: 'createContact',
        name: 'Create contact',
        description: 'Add a contact.',
        method: 'POST',
        path: '/contacts',
        params: [req('email', 'Email', { to: 'properties.email' }), p('firstname', 'First name', { to: 'properties.firstname' }), p('lastname', 'Last name', { to: 'properties.lastname' }), p('phone', 'Phone', { to: 'properties.phone' }), p('company', 'Company', { to: 'properties.company' }), json('extra', 'More properties (JSON)', { to: 'properties.$' })],
        simplify: (b) => ({ id: (b as { id?: string }).id, ...((b as { properties?: object }).properties ?? {}) }),
      },
      { key: 'updateContact', name: 'Update contact', description: 'Change contact properties.', method: 'PATCH', path: '/contacts/{contactId}', params: [path('contactId', 'Contact ID'), json('properties', 'Properties (JSON)', { required: true, to: 'properties' })] },
      {
        key: 'findContact',
        name: 'Find contact by email',
        description: 'Search contacts by exact email.',
        method: 'POST',
        path: '/contacts/search',
        params: [req('email', 'Email')],
        build: (v) => ({ filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: v.email }] }], properties: ['email', 'firstname', 'lastname', 'phone', 'company', 'lifecyclestage'] }),
        simplify: first(['results', 0]),
      },
      { key: 'createCompany', name: 'Create company', description: 'Add a company.', method: 'POST', path: '/companies', params: [req('name', 'Name', { to: 'properties.name' }), p('domain', 'Domain', { to: 'properties.domain' }), json('extra', 'More properties (JSON)', { to: 'properties.$' })] },
      { key: 'createDeal', name: 'Create deal', description: 'Add a deal.', method: 'POST', path: '/deals', params: [req('dealname', 'Deal name', { to: 'properties.dealname' }), p('amount', 'Amount', { to: 'properties.amount' }), p('dealstage', 'Stage ID', { to: 'properties.dealstage' }), p('pipeline', 'Pipeline ID', { to: 'properties.pipeline', default: 'default' })] },
    ],
  },
  {
    key: 'salesforce',
    name: 'Salesforce',
    category: 'CRM',
    color: '#00A1E0',
    description: 'Create, update and query any sObject.',
    baseUrl: '{cred.baseUrl}/services/data/v59.0',
    auth: { kind: 'bearer' },
    credential: { baseUrl: 'Instance URL, e.g. https://acme.my.salesforce.com', apiKey: 'Access token' },
    operations: [
      { key: 'create', name: 'Create record', description: 'Create a Lead, Contact, Opportunity, …', method: 'POST', path: '/sobjects/{object}', params: [path('object', 'Object', { default: 'Lead' }), json('fields', 'Fields (JSON)', { required: true, to: '$', placeholder: '{"LastName":"Doe","Company":"Acme"}' })] },
      { key: 'update', name: 'Update record', description: 'Change fields on a record.', method: 'PATCH', path: '/sobjects/{object}/{id}', params: [path('object', 'Object'), path('id', 'Record ID'), json('fields', 'Fields (JSON)', { required: true, to: '$' })] },
      { key: 'get', name: 'Get record', description: 'Read a record.', method: 'GET', path: '/sobjects/{object}/{id}', params: [path('object', 'Object'), path('id', 'Record ID')] },
      { key: 'query', name: 'SOQL query', description: 'Run a SOQL query.', method: 'GET', path: '/query', params: [req('q', 'SOQL', { in: 'query', placeholder: "SELECT Id, Name FROM Lead WHERE Email = 'a@b.com'" })], simplify: first(['records']) },
    ],
  },
  {
    key: 'pipedrive',
    name: 'Pipedrive',
    category: 'CRM',
    color: '#1A1A1A',
    description: 'People, deals, notes and activities.',
    baseUrl: 'https://api.pipedrive.com/v1',
    auth: { kind: 'custom', query: { api_token: '{cred.apiKey}' } },
    credential: { apiKey: 'API token' },
    operations: [
      { key: 'createPerson', name: 'Create person', description: 'Add a person.', method: 'POST', path: '/persons', params: [req('name', 'Name'), p('email', 'Email'), p('phone', 'Phone'), p('org_id', 'Organization ID', { type: 'number' })], simplify: first(['data']) },
      { key: 'createDeal', name: 'Create deal', description: 'Add a deal.', method: 'POST', path: '/deals', params: [req('title', 'Title'), p('value', 'Value', { type: 'number' }), p('currency', 'Currency'), p('person_id', 'Person ID', { type: 'number' })], simplify: first(['data']) },
      { key: 'searchPersons', name: 'Search persons', description: 'Find people by name, email or phone.', method: 'GET', path: '/persons/search', params: [req('term', 'Search term', { in: 'query' })], simplify: first(['data', 'items']) },
      { key: 'addNote', name: 'Add note', description: 'Attach a note to a deal or person.', method: 'POST', path: '/notes', params: [req('content', 'Note', { type: 'text' }), p('deal_id', 'Deal ID', { type: 'number' }), p('person_id', 'Person ID', { type: 'number' })] },
      { key: 'createActivity', name: 'Create activity', description: 'Schedule a call, meeting or task.', method: 'POST', path: '/activities', params: [req('subject', 'Subject'), p('type', 'Type', { default: 'call' }), p('due_date', 'Due date (YYYY-MM-DD)'), p('deal_id', 'Deal ID', { type: 'number' })] },
    ],
  },
  {
    key: 'intercom',
    name: 'Intercom',
    category: 'Support',
    color: '#1F8DED',
    description: 'Create and find contacts, tag users.',
    baseUrl: 'https://api.intercom.io',
    auth: { kind: 'bearer' },
    headers: { 'Intercom-Version': '2.11' },
    credential: { apiKey: 'Access token' },
    operations: [
      { key: 'createContact', name: 'Create contact', description: 'Add a user or lead.', method: 'POST', path: '/contacts', params: [p('role', 'Role', { type: 'select', options: ['user', 'lead'], default: 'user' }), req('email', 'Email'), p('name', 'Name'), json('custom_attributes', 'Custom attributes (JSON)')] },
      {
        key: 'findContact',
        name: 'Find contact by email',
        description: 'Search contacts by email.',
        method: 'POST',
        path: '/contacts/search',
        params: [req('email', 'Email')],
        build: (v) => ({ query: { field: 'email', operator: '=', value: v.email } }),
        simplify: first(['data', 0]),
      },
    ],
  },
  {
    key: 'zendesk',
    name: 'Zendesk',
    category: 'Support',
    color: '#03363D',
    description: 'Create, update and search tickets.',
    baseUrl: '{cred.baseUrl}/api/v2',
    auth: { kind: 'basic', user: 'username', pass: 'apiKey' },
    credential: { baseUrl: 'Subdomain URL, e.g. https://acme.zendesk.com', username: 'Agent email + /token (you@acme.com/token)', apiKey: 'API token' },
    operations: [
      {
        key: 'createTicket',
        name: 'Create ticket',
        description: 'Open a ticket.',
        method: 'POST',
        path: '/tickets',
        params: [req('subject', 'Subject', { to: 'ticket.subject' }), req('body', 'Description', { type: 'text', to: 'ticket.comment.body' }), p('email', 'Requester email', { to: 'ticket.requester.email' }), p('priority', 'Priority', { type: 'select', options: PRIORITY, to: 'ticket.priority' }), p('tags', 'Tags', { type: 'list', to: 'ticket.tags' })],
        simplify: first(['ticket']),
      },
      {
        key: 'updateTicket',
        name: 'Update ticket',
        description: 'Change status or add a comment.',
        method: 'PUT',
        path: '/tickets/{ticketId}',
        params: [path('ticketId', 'Ticket ID'), p('status', 'Status', { type: 'select', options: ['open', 'pending', 'hold', 'solved', 'closed'], to: 'ticket.status' }), p('comment', 'Comment', { type: 'text', to: 'ticket.comment.body' }), p('public', 'Public comment', { type: 'boolean', to: 'ticket.comment.public' })],
      },
      { key: 'getTicket', name: 'Get ticket', description: 'Read a ticket.', method: 'GET', path: '/tickets/{ticketId}', params: [path('ticketId', 'Ticket ID')], simplify: first(['ticket']) },
      { key: 'search', name: 'Search', description: 'Zendesk search syntax.', method: 'GET', path: '/search', params: [req('query', 'Query', { in: 'query', placeholder: 'type:ticket status:open' })], simplify: first(['results']) },
    ],
  },
  {
    key: 'freshdesk',
    name: 'Freshdesk',
    category: 'Support',
    color: '#25C16F',
    description: 'Create and update support tickets.',
    baseUrl: '{cred.baseUrl}/api/v2',
    auth: { kind: 'basic', user: 'apiKey', pass: 'password' },
    credential: { baseUrl: 'Helpdesk URL, e.g. https://acme.freshdesk.com', apiKey: 'API key', password: 'Password (use X)' },
    operations: [
      { key: 'createTicket', name: 'Create ticket', description: 'Open a ticket.', method: 'POST', path: '/tickets', params: [req('email', 'Requester email'), req('subject', 'Subject'), req('description', 'Description', { type: 'text' }), p('priority', 'Priority (1–4)', { type: 'number', default: 1 }), p('status', 'Status (2 open)', { type: 'number', default: 2 })] },
      { key: 'updateTicket', name: 'Update ticket', description: 'Change status or priority.', method: 'PUT', path: '/tickets/{ticketId}', params: [path('ticketId', 'Ticket ID'), p('status', 'Status', { type: 'number' }), p('priority', 'Priority', { type: 'number' })] },
      { key: 'reply', name: 'Reply to ticket', description: 'Send a public reply.', method: 'POST', path: '/tickets/{ticketId}/reply', params: [path('ticketId', 'Ticket ID'), req('body', 'Reply (HTML)', { type: 'text' })] },
    ],
  },

  /* ── Payments & commerce ───────────────────────────────────── */
  {
    key: 'stripe',
    name: 'Stripe',
    category: 'Payments',
    color: '#635BFF',
    description: 'Customers, invoices, payment links, refunds and products.',
    docsUrl: 'https://stripe.com/docs/api',
    baseUrl: 'https://api.stripe.com/v1',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Secret key (sk_…)' },
    operations: [
      { key: 'createCustomer', name: 'Create customer', description: 'Add a customer.', method: 'POST', path: '/customers', bodyType: 'form', params: [req('email', 'Email'), p('name', 'Name'), p('description', 'Description'), p('phone', 'Phone')] },
      { key: 'getCustomer', name: 'Get customer', description: 'Read a customer.', method: 'GET', path: '/customers/{customerId}', params: [path('customerId', 'Customer ID')] },
      { key: 'searchCustomers', name: 'Search customers', description: 'Stripe search query.', method: 'GET', path: '/customers/search', params: [req('query', 'Query', { in: 'query', placeholder: "email:'a@b.com'" })], simplify: first(['data']) },
      { key: 'listCharges', name: 'List charges', description: 'Recent charges.', method: 'GET', path: '/charges', params: [limit('limit', 'Limit', 10), q('customer', 'Customer ID')], simplify: first(['data']) },
      { key: 'createProduct', name: 'Create product', description: 'Add a product.', method: 'POST', path: '/products', bodyType: 'form', params: [req('name', 'Name'), p('description', 'Description')] },
      { key: 'createPrice', name: 'Create price', description: 'Price for a product (amount in cents).', method: 'POST', path: '/prices', bodyType: 'form', params: [req('product', 'Product ID'), req('unit_amount', 'Amount (cents)', { type: 'number' }), req('currency', 'Currency', { default: 'usd' })] },
      { key: 'paymentLink', name: 'Create payment link', description: 'Shareable checkout link for a price.', method: 'POST', path: '/payment_links', bodyType: 'form', params: [req('price', 'Price ID', { to: 'line_items[0][price]' }), p('quantity', 'Quantity', { type: 'number', default: 1, to: 'line_items[0][quantity]' })], simplify: (b) => pick(b, ['id', 'url']) },
      { key: 'invoiceItem', name: 'Add invoice item', description: 'Pending charge on the next invoice.', method: 'POST', path: '/invoiceitems', bodyType: 'form', params: [req('customer', 'Customer ID'), req('amount', 'Amount (cents)', { type: 'number' }), req('currency', 'Currency', { default: 'usd' }), p('description', 'Description')] },
      { key: 'createInvoice', name: 'Create invoice', description: 'Invoice pending items for a customer.', method: 'POST', path: '/invoices', bodyType: 'form', params: [req('customer', 'Customer ID'), p('collection_method', 'Collection', { type: 'select', options: ['charge_automatically', 'send_invoice'], default: 'send_invoice' }), p('days_until_due', 'Days until due', { type: 'number', default: 14 }), p('auto_advance', 'Auto-finalize', { type: 'boolean', default: true })] },
      { key: 'refund', name: 'Refund payment', description: 'Refund all or part of a payment.', method: 'POST', path: '/refunds', bodyType: 'form', params: [req('payment_intent', 'Payment intent ID'), p('amount', 'Amount (cents, empty = full)', { type: 'number' })] },
    ],
  },
  {
    key: 'razorpay',
    name: 'Razorpay',
    category: 'Payments',
    color: '#0C2451',
    description: 'Orders, payment links and payments (India).',
    baseUrl: 'https://api.razorpay.com/v1',
    auth: { kind: 'basic', user: 'username', pass: 'password' },
    credential: { username: 'Key ID', password: 'Key secret' },
    operations: [
      { key: 'createOrder', name: 'Create order', description: 'Amount in paise.', method: 'POST', path: '/orders', params: [req('amount', 'Amount (paise)', { type: 'number' }), req('currency', 'Currency', { default: 'INR' }), p('receipt', 'Receipt')] },
      { key: 'paymentLink', name: 'Create payment link', description: 'Send a payment link by email/SMS.', method: 'POST', path: '/payment_links', params: [req('amount', 'Amount (paise)', { type: 'number' }), req('currency', 'Currency', { default: 'INR' }), p('description', 'Description'), p('email', 'Customer email', { to: 'customer.email' }), p('contact', 'Customer phone', { to: 'customer.contact' }), p('notifyEmail', 'Email link', { type: 'boolean', to: 'notify.email' }), p('notifySms', 'SMS link', { type: 'boolean', to: 'notify.sms' })], simplify: (b) => pick(b, ['id', 'short_url', 'status']) },
      { key: 'getPayment', name: 'Get payment', description: 'Read a payment.', method: 'GET', path: '/payments/{paymentId}', params: [path('paymentId', 'Payment ID')] },
    ],
  },
  {
    key: 'shopify',
    name: 'Shopify',
    category: 'E-commerce',
    color: '#95BF47',
    description: 'Orders, products and customers.',
    baseUrl: '{cred.baseUrl}/admin/api/2024-01',
    auth: { kind: 'custom', headers: { 'X-Shopify-Access-Token': '{cred.apiKey}' } },
    credential: { baseUrl: 'Store URL, e.g. https://acme.myshopify.com', apiKey: 'Admin API access token' },
    operations: [
      { key: 'listOrders', name: 'List orders', description: 'Recent orders.', method: 'GET', path: '/orders.json', params: [q('status', 'Status', { type: 'select', options: ['open', 'closed', 'cancelled', 'any'], default: 'any' }), limit('limit', 'Limit', 25), q('created_at_min', 'Created after (ISO)')], simplify: first(['orders']) },
      { key: 'getOrder', name: 'Get order', description: 'Read an order.', method: 'GET', path: '/orders/{orderId}.json', params: [path('orderId', 'Order ID')], simplify: first(['order']) },
      { key: 'listProducts', name: 'List products', description: 'Products in the store.', method: 'GET', path: '/products.json', params: [limit('limit', 'Limit', 25)], simplify: first(['products']) },
      { key: 'createProduct', name: 'Create product', description: 'Add a product.', method: 'POST', path: '/products.json', params: [req('title', 'Title', { to: 'product.title' }), p('body_html', 'Description (HTML)', { type: 'text', to: 'product.body_html' }), p('vendor', 'Vendor', { to: 'product.vendor' }), p('tags', 'Tags', { to: 'product.tags' })], simplify: first(['product']) },
      { key: 'createCustomer', name: 'Create customer', description: 'Add a customer.', method: 'POST', path: '/customers.json', params: [req('email', 'Email', { to: 'customer.email' }), p('first_name', 'First name', { to: 'customer.first_name' }), p('last_name', 'Last name', { to: 'customer.last_name' }), p('tags', 'Tags', { to: 'customer.tags' })], simplify: first(['customer']) },
    ],
  },
  {
    key: 'woocommerce',
    name: 'WooCommerce',
    category: 'E-commerce',
    color: '#96588A',
    description: 'Orders and products on WooCommerce stores.',
    baseUrl: '{cred.baseUrl}/wp-json/wc/v3',
    auth: { kind: 'basic', user: 'username', pass: 'password' },
    credential: { baseUrl: 'Store URL', username: 'Consumer key', password: 'Consumer secret' },
    operations: [
      { key: 'listOrders', name: 'List orders', description: 'Orders by status.', method: 'GET', path: '/orders', params: [q('status', 'Status', { default: 'processing' }), limit('per_page', 'Limit', 20)] },
      { key: 'getOrder', name: 'Get order', description: 'Read an order.', method: 'GET', path: '/orders/{orderId}', params: [path('orderId', 'Order ID')] },
      { key: 'updateOrder', name: 'Update order status', description: 'Change an order status.', method: 'PUT', path: '/orders/{orderId}', params: [path('orderId', 'Order ID'), req('status', 'Status', { type: 'select', options: ['pending', 'processing', 'on-hold', 'completed', 'cancelled', 'refunded'] })] },
      { key: 'createProduct', name: 'Create product', description: 'Add a product.', method: 'POST', path: '/products', params: [req('name', 'Name'), p('regular_price', 'Price'), p('description', 'Description', { type: 'text' })] },
    ],
  },

  /* ── AI ────────────────────────────────────────────────────── */
  {
    key: 'openai',
    name: 'OpenAI',
    category: 'AI',
    color: '#10A37F',
    description: 'Chat, images, embeddings and moderation.',
    baseUrl: '{cred.baseUrl|https://api.openai.com/v1}',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'API key', baseUrl: 'Base URL (optional, for proxies / Azure-compatible)' },
    operations: [
      ...chatOps('gpt-4o-mini'),
      {
        key: 'image',
        name: 'Generate image',
        description: 'Create an image from a prompt.',
        method: 'POST',
        path: '/images/generations',
        params: [req('prompt', 'Prompt', { type: 'text' }), p('model', 'Model', { default: 'dall-e-3' }), p('size', 'Size', { type: 'select', options: ['1024x1024', '1792x1024', '1024x1792'], default: '1024x1024' })],
        simplify: first(['data', 0]),
      },
      { key: 'embedding', name: 'Create embedding', description: 'Vector embedding for text.', method: 'POST', path: '/embeddings', params: [req('input', 'Text', { type: 'text' }), p('model', 'Model', { default: 'text-embedding-3-small' })], simplify: first(['data', 0, 'embedding']) },
      { key: 'moderate', name: 'Moderate text', description: 'Flag harmful content.', method: 'POST', path: '/moderations', params: [req('input', 'Text', { type: 'text' })], simplify: first(['results', 0]) },
    ],
  },
  {
    key: 'anthropic',
    name: 'Anthropic Claude',
    category: 'AI',
    color: '#D97757',
    description: 'Claude messages API.',
    baseUrl: 'https://api.anthropic.com/v1',
    auth: { kind: 'custom', headers: { 'x-api-key': '{cred.apiKey}', 'anthropic-version': '2023-06-01' } },
    credential: { apiKey: 'API key' },
    operations: [
      {
        key: 'message',
        name: 'Send message',
        description: 'Prompt Claude and get the reply.',
        method: 'POST',
        path: '/messages',
        params: [req('prompt', 'Prompt', { type: 'text' }), p('system', 'System instructions', { type: 'text' }), p('model', 'Model', { default: 'claude-3-5-haiku-latest' }), p('max_tokens', 'Max tokens', { type: 'number', default: 1024 })],
        build: (v) => ({ model: v.model || 'claude-3-5-haiku-latest', max_tokens: Number(v.max_tokens) || 1024, ...(v.system ? { system: v.system } : {}), messages: [{ role: 'user', content: String(v.prompt ?? '') }] }),
        simplify: first(['content', 0, 'text']),
      },
    ],
  },
  {
    key: 'gemini',
    name: 'Google Gemini',
    category: 'AI',
    color: '#8E75B2',
    description: 'Generate text with Gemini models.',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    auth: { kind: 'custom', query: { key: '{cred.apiKey}' } },
    credential: { apiKey: 'API key' },
    operations: [
      {
        key: 'generate',
        name: 'Generate text',
        description: 'Prompt a Gemini model.',
        method: 'POST',
        path: '/models/{model}:generateContent',
        params: [path('model', 'Model', { default: 'gemini-1.5-flash' }), req('prompt', 'Prompt', { type: 'text' })],
        build: (v) => ({ contents: [{ parts: [{ text: String(v.prompt ?? '') }] }] }),
        simplify: first(['candidates', 0, 'content', 'parts', 0, 'text']),
      },
    ],
  },
  { key: 'mistral', name: 'Mistral AI', category: 'AI', color: '#FA520F', description: 'Mistral chat models.', baseUrl: 'https://api.mistral.ai/v1', auth: { kind: 'bearer' }, credential: { apiKey: 'API key' }, operations: chatOps('mistral-small-latest') },
  { key: 'groq', name: 'Groq', category: 'AI', color: '#F55036', description: 'Ultra-fast open model inference.', baseUrl: 'https://api.groq.com/openai/v1', auth: { kind: 'bearer' }, credential: { apiKey: 'API key' }, operations: chatOps('llama-3.1-8b-instant') },
  { key: 'perplexity', name: 'Perplexity', category: 'AI', color: '#20808D', description: 'Answers grounded in live web search.', baseUrl: 'https://api.perplexity.ai', auth: { kind: 'bearer' }, credential: { apiKey: 'API key' }, operations: chatOps('sonar') },
  {
    key: 'deepl',
    name: 'DeepL',
    category: 'AI',
    color: '#0F2B46',
    description: 'High quality machine translation.',
    baseUrl: '{cred.baseUrl|https://api-free.deepl.com}/v2',
    auth: { kind: 'custom', headers: { Authorization: 'DeepL-Auth-Key {cred.apiKey}' } },
    credential: { apiKey: 'Auth key', baseUrl: 'API URL (Pro: https://api.deepl.com)' },
    operations: [
      {
        key: 'translate',
        name: 'Translate text',
        description: 'Translate into a target language.',
        method: 'POST',
        path: '/translate',
        params: [req('text', 'Text', { type: 'text' }), req('target_lang', 'Target language', { default: 'EN-US', placeholder: 'DE, FR, ES, JA…' }), p('source_lang', 'Source language (auto if empty)')],
        build: (v) => ({ text: [String(v.text ?? '')], target_lang: v.target_lang, ...(v.source_lang ? { source_lang: v.source_lang } : {}) }),
        simplify: first(['translations', 0, 'text']),
      },
    ],
  },

  /* ── Marketing, content & analytics ────────────────────────── */
  {
    key: 'wordpress',
    name: 'WordPress',
    category: 'Content',
    color: '#21759B',
    description: 'Create and list posts (application password).',
    baseUrl: '{cred.baseUrl}/wp-json/wp/v2',
    auth: { kind: 'basic', user: 'username', pass: 'password' },
    credential: { baseUrl: 'Site URL', username: 'Username', password: 'Application password' },
    operations: [
      { key: 'createPost', name: 'Create post', description: 'Draft or publish a post.', method: 'POST', path: '/posts', params: [req('title', 'Title'), req('content', 'Content (HTML)', { type: 'text' }), p('status', 'Status', { type: 'select', options: ['draft', 'publish', 'pending', 'private'], default: 'draft' }), p('excerpt', 'Excerpt')], simplify: (b) => pick(b, ['id', 'link', 'status']) },
      { key: 'listPosts', name: 'List posts', description: 'Recent posts.', method: 'GET', path: '/posts', params: [q('search', 'Search'), limit('per_page', 'Limit', 10)] },
    ],
  },
  {
    key: 'webflow',
    name: 'Webflow',
    category: 'Content',
    color: '#4353FF',
    description: 'Create CMS collection items.',
    baseUrl: 'https://api.webflow.com/v2',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Site API token' },
    operations: [
      { key: 'createItem', name: 'Create CMS item', description: 'Add an item to a collection.', method: 'POST', path: '/collections/{collectionId}/items', params: [path('collectionId', 'Collection ID'), json('fieldData', 'Fields (JSON)', { required: true, placeholder: '{"name":"Hello","slug":"hello"}' }), p('isDraft', 'Draft', { type: 'boolean', default: true })] },
    ],
  },
  {
    key: 'typeform',
    name: 'Typeform',
    category: 'Forms',
    color: '#262627',
    description: 'Read form responses.',
    baseUrl: 'https://api.typeform.com',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Personal token' },
    operations: [
      { key: 'responses', name: 'List responses', description: 'Latest responses for a form.', method: 'GET', path: '/forms/{formId}/responses', params: [path('formId', 'Form ID'), q('since', 'Since (ISO)'), limit('page_size', 'Limit', 25)], simplify: first(['items']) },
      { key: 'forms', name: 'List forms', description: 'Forms in the account.', method: 'GET', path: '/forms', params: [], simplify: first(['items']) },
    ],
  },
  {
    key: 'calendly',
    name: 'Calendly',
    category: 'Scheduling',
    color: '#006BFF',
    description: 'Scheduled events and invitees.',
    baseUrl: 'https://api.calendly.com',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Personal access token' },
    operations: [
      { key: 'me', name: 'Get current user', description: 'Returns your user URI (needed for listing events).', method: 'GET', path: '/users/me', params: [], simplify: first(['resource']) },
      { key: 'events', name: 'List scheduled events', description: 'Upcoming or past events.', method: 'GET', path: '/scheduled_events', params: [req('user', 'User URI', { in: 'query' }), q('status', 'Status', { type: 'select', options: ['active', 'canceled'], default: 'active' }), q('min_start_time', 'From (ISO)'), limit('count', 'Limit', 20)], simplify: first(['collection']) },
    ],
  },
  {
    key: 'zoom',
    name: 'Zoom',
    category: 'Scheduling',
    color: '#2D8CFF',
    description: 'Create and list meetings.',
    baseUrl: 'https://api.zoom.us/v2',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'OAuth access token' },
    operations: [
      { key: 'createMeeting', name: 'Create meeting', description: 'Schedule a meeting.', method: 'POST', path: '/users/me/meetings', constBody: { type: 2 }, params: [req('topic', 'Topic'), req('start_time', 'Start (ISO)'), p('duration', 'Duration (minutes)', { type: 'number', default: 30 }), p('agenda', 'Agenda', { type: 'text' })], simplify: (b) => pick(b, ['id', 'join_url', 'start_url', 'password']) },
      { key: 'listMeetings', name: 'List meetings', description: 'Upcoming meetings.', method: 'GET', path: '/users/me/meetings', constQuery: { type: 'upcoming' }, params: [limit('page_size', 'Limit', 30)], simplify: first(['meetings']) },
    ],
  },
  {
    key: 'bitly',
    name: 'Bitly',
    category: 'Marketing',
    color: '#EE6123',
    description: 'Shorten links.',
    baseUrl: 'https://api-ssl.bitly.com/v4',
    auth: { kind: 'bearer' },
    credential: { apiKey: 'Access token' },
    operations: [{ key: 'shorten', name: 'Shorten URL', description: 'Create a short link.', method: 'POST', path: '/shorten', params: [req('long_url', 'URL'), p('domain', 'Domain', { default: 'bit.ly' })], simplify: first(['link']) }],
  },
  {
    key: 'hunter',
    name: 'Hunter',
    category: 'Marketing',
    color: '#FF5722',
    description: 'Find and verify professional emails.',
    baseUrl: 'https://api.hunter.io/v2',
    auth: { kind: 'custom', query: { api_key: '{cred.apiKey}' } },
    credential: { apiKey: 'API key' },
    operations: [
      { key: 'find', name: 'Find email', description: 'Guess someone’s work email.', method: 'GET', path: '/email-finder', params: [req('domain', 'Company domain', { in: 'query' }), req('first_name', 'First name', { in: 'query' }), req('last_name', 'Last name', { in: 'query' })], simplify: first(['data']) },
      { key: 'verify', name: 'Verify email', description: 'Check deliverability.', method: 'GET', path: '/email-verifier', params: [req('email', 'Email', { in: 'query' })], simplify: first(['data']) },
      { key: 'domain', name: 'Domain search', description: 'Emails found for a domain.', method: 'GET', path: '/domain-search', params: [req('domain', 'Domain', { in: 'query' }), limit('limit', 'Limit', 10)], simplify: first(['data']) },
    ],
  },
  {
    key: 'segment',
    name: 'Segment',
    category: 'Analytics',
    color: '#52BD94',
    description: 'Track events and identify users.',
    baseUrl: 'https://api.segment.io/v1',
    auth: { kind: 'basic', user: 'apiKey', pass: 'password' },
    credential: { apiKey: 'Write key' },
    operations: [
      { key: 'track', name: 'Track event', description: 'Send an analytics event.', method: 'POST', path: '/track', params: [req('userId', 'User ID'), req('event', 'Event name'), json('properties', 'Properties (JSON)')] },
      { key: 'identify', name: 'Identify user', description: 'Set user traits.', method: 'POST', path: '/identify', params: [req('userId', 'User ID'), json('traits', 'Traits (JSON)')] },
    ],
  },
  {
    key: 'posthog',
    name: 'PostHog',
    category: 'Analytics',
    color: '#F54E00',
    description: 'Capture product analytics events.',
    baseUrl: '{cred.baseUrl|https://us.i.posthog.com}',
    auth: { kind: 'custom', body: { api_key: '{cred.apiKey}' } },
    credential: { apiKey: 'Project API key', baseUrl: 'Host (EU: https://eu.i.posthog.com)' },
    operations: [{ key: 'capture', name: 'Capture event', description: 'Send an event.', method: 'POST', path: '/capture/', params: [req('event', 'Event'), req('distinct_id', 'Distinct ID'), json('properties', 'Properties (JSON)')] }],
  },

  /* ── Databases & backends ──────────────────────────────────── */
  {
    key: 'supabase',
    name: 'Supabase',
    category: 'Database',
    color: '#3ECF8E',
    description: 'Insert, select, update and delete table rows.',
    baseUrl: '{cred.baseUrl}/rest/v1',
    auth: { kind: 'custom', headers: { apikey: '{cred.apiKey}', Authorization: 'Bearer {cred.apiKey}' } },
    headers: { Prefer: 'return=representation' },
    credential: { baseUrl: 'Project URL', apiKey: 'Service role or anon key' },
    operations: [
      { key: 'insert', name: 'Insert row', description: 'Add a row.', method: 'POST', path: '/{table}', params: [path('table', 'Table'), json('row', 'Row (JSON)', { required: true, to: '$' })] },
      { key: 'select', name: 'Select rows', description: 'PostgREST filters, e.g. email=eq.a@b.com', method: 'GET', path: '/{table}?{filter*}', params: [path('table', 'Table'), p('filter', 'Filter', { in: 'path', placeholder: 'status=eq.open&limit=10' }), q('select', 'Columns', { default: '*' })] },
      { key: 'update', name: 'Update rows', description: 'Update rows matching a filter.', method: 'PATCH', path: '/{table}?{filter*}', params: [path('table', 'Table'), path('filter', 'Filter', { placeholder: 'id=eq.42' }), json('values', 'Values (JSON)', { required: true, to: '$' })] },
      { key: 'delete', name: 'Delete rows', description: 'Delete rows matching a filter.', method: 'DELETE', path: '/{table}?{filter*}', params: [path('table', 'Table'), path('filter', 'Filter', { placeholder: 'id=eq.42' })] },
    ],
  },
  {
    key: 'baserow',
    name: 'Baserow',
    category: 'Database',
    color: '#5190EF',
    description: 'Open-source Airtable alternative.',
    baseUrl: '{cred.baseUrl|https://api.baserow.io}/api/database/rows/table',
    auth: { kind: 'custom', headers: { Authorization: 'Token {cred.apiKey}' } },
    credential: { apiKey: 'Database token', baseUrl: 'Self-hosted URL (optional)' },
    operations: [
      { key: 'create', name: 'Create row', description: 'Add a row.', method: 'POST', path: '/{tableId}/', constQuery: { user_field_names: 'true' }, params: [path('tableId', 'Table ID'), json('row', 'Row (JSON)', { required: true, to: '$' })] },
      { key: 'list', name: 'List rows', description: 'Search rows.', method: 'GET', path: '/{tableId}/', constQuery: { user_field_names: 'true' }, params: [path('tableId', 'Table ID'), q('search', 'Search'), limit('size', 'Limit', 50)], simplify: first(['results']) },
      { key: 'update', name: 'Update row', description: 'Change a row.', method: 'PATCH', path: '/{tableId}/{rowId}/', constQuery: { user_field_names: 'true' }, params: [path('tableId', 'Table ID'), path('rowId', 'Row ID'), json('row', 'Fields (JSON)', { required: true, to: '$' })] },
    ],
  },

  /* ── Incident & ops ────────────────────────────────────────── */
  {
    key: 'pagerduty',
    name: 'PagerDuty',
    category: 'DevOps',
    color: '#06AC38',
    description: 'Trigger and resolve incidents (Events API v2).',
    baseUrl: 'https://events.pagerduty.com/v2',
    auth: { kind: 'custom', body: { routing_key: '{cred.apiKey}' } },
    credential: { apiKey: 'Integration (routing) key' },
    operations: [
      {
        key: 'trigger',
        name: 'Trigger incident',
        description: 'Page the on-call.',
        method: 'POST',
        path: '/enqueue',
        constBody: { event_action: 'trigger' },
        params: [req('summary', 'Summary', { to: 'payload.summary' }), p('severity', 'Severity', { type: 'select', options: ['critical', 'error', 'warning', 'info'], default: 'error', to: 'payload.severity' }), p('source', 'Source', { default: 'holqen', to: 'payload.source' }), p('dedup_key', 'Dedup key')],
      },
      { key: 'resolve', name: 'Resolve incident', description: 'Resolve by dedup key.', method: 'POST', path: '/enqueue', constBody: { event_action: 'resolve' }, params: [req('dedup_key', 'Dedup key')] },
    ],
  },
  {
    key: 'opsgenie',
    name: 'Opsgenie',
    category: 'DevOps',
    color: '#2684FF',
    description: 'Create and close alerts.',
    baseUrl: 'https://api.opsgenie.com/v2',
    auth: { kind: 'custom', headers: { Authorization: 'GenieKey {cred.apiKey}' } },
    credential: { apiKey: 'API key' },
    operations: [
      { key: 'createAlert', name: 'Create alert', description: 'Open an alert.', method: 'POST', path: '/alerts', params: [req('message', 'Message'), p('description', 'Description', { type: 'text' }), p('priority', 'Priority', { type: 'select', options: ['P1', 'P2', 'P3', 'P4', 'P5'], default: 'P3' }), p('alias', 'Alias (dedupe)')] },
      { key: 'closeAlert', name: 'Close alert', description: 'Close by alias.', method: 'POST', path: '/alerts/{alias}/close', constQuery: { identifierType: 'alias' }, params: [path('alias', 'Alias'), p('note', 'Note')] },
    ],
  },

  /* ── Data & utilities (no or simple keys) ──────────────────── */
  {
    key: 'openweather',
    name: 'OpenWeather',
    category: 'Data',
    color: '#EB6E4B',
    description: 'Current weather and forecasts.',
    baseUrl: 'https://api.openweathermap.org/data/2.5',
    auth: { kind: 'custom', query: { appid: '{cred.apiKey}' } },
    credential: { apiKey: 'API key' },
    operations: [
      { key: 'current', name: 'Current weather', description: 'Weather for a city.', method: 'GET', path: '/weather', params: [req('q', 'City', { in: 'query', placeholder: 'London,UK' }), q('units', 'Units', { type: 'select', options: ['metric', 'imperial', 'standard'], default: 'metric' })] },
      { key: 'forecast', name: '5-day forecast', description: '3-hour step forecast.', method: 'GET', path: '/forecast', params: [req('q', 'City', { in: 'query' }), q('units', 'Units', { type: 'select', options: ['metric', 'imperial', 'standard'], default: 'metric' }), limit('cnt', 'Steps', 8)], simplify: first(['list']) },
    ],
  },
  {
    key: 'exchangeRates',
    name: 'Exchange rates',
    category: 'Data',
    color: '#2E7D32',
    description: 'Daily currency exchange rates (no key needed).',
    baseUrl: 'https://open.er-api.com/v6',
    auth: { kind: 'none' },
    operations: [
      { key: 'latest', name: 'Latest rates', description: 'Rates for a base currency.', method: 'GET', path: '/latest/{base}', params: [path('base', 'Base currency', { default: 'USD' })], simplify: first(['rates']) },
    ],
  },
  {
    key: 'coingecko',
    name: 'CoinGecko',
    category: 'Data',
    color: '#8DC63F',
    description: 'Crypto prices (no key needed).',
    baseUrl: 'https://api.coingecko.com/api/v3',
    auth: { kind: 'none' },
    operations: [
      { key: 'price', name: 'Get price', description: 'Prices for coins.', method: 'GET', path: '/simple/price', params: [req('ids', 'Coin IDs', { in: 'query', default: 'bitcoin,ethereum' }), req('vs_currencies', 'Currencies', { in: 'query', default: 'usd' }), q('include_24hr_change', '24h change', { type: 'boolean' })] },
    ],
  },
  {
    key: 'ipinfo',
    name: 'IPinfo',
    category: 'Data',
    color: '#3093EB',
    description: 'Geolocate an IP address.',
    baseUrl: 'https://ipinfo.io',
    auth: { kind: 'custom', query: { token: '{cred.apiKey}' } },
    credential: { apiKey: 'Token (optional)' },
    operations: [{ key: 'lookup', name: 'Look up IP', description: 'City, region, country, org.', method: 'GET', path: '/{ip}/json', params: [path('ip', 'IP address')] }],
  },
  {
    key: 'newsapi',
    name: 'NewsAPI',
    category: 'Data',
    color: '#111111',
    description: 'Search news articles.',
    baseUrl: 'https://newsapi.org/v2',
    auth: { kind: 'custom', headers: { 'X-Api-Key': '{cred.apiKey}' } },
    credential: { apiKey: 'API key' },
    operations: [
      { key: 'search', name: 'Search articles', description: 'Articles matching a query.', method: 'GET', path: '/everything', params: [req('q', 'Query', { in: 'query' }), q('sortBy', 'Sort', { type: 'select', options: ['publishedAt', 'relevancy', 'popularity'], default: 'publishedAt' }), q('language', 'Language', { default: 'en' }), limit('pageSize', 'Limit', 10)], simplify: first(['articles']) },
      { key: 'headlines', name: 'Top headlines', description: 'Headlines by country or category.', method: 'GET', path: '/top-headlines', params: [q('country', 'Country', { default: 'us' }), q('category', 'Category', { type: 'select', options: ['business', 'technology', 'science', 'health', 'sports', 'entertainment', 'general'] }), limit('pageSize', 'Limit', 10)], simplify: first(['articles']) },
    ],
  },
  {
    key: 'unsplash',
    name: 'Unsplash',
    category: 'Data',
    color: '#000000',
    description: 'Search free photos.',
    baseUrl: 'https://api.unsplash.com',
    auth: { kind: 'custom', headers: { Authorization: 'Client-ID {cred.apiKey}' } },
    credential: { apiKey: 'Access key' },
    operations: [
      { key: 'search', name: 'Search photos', description: 'Photos matching a query.', method: 'GET', path: '/search/photos', params: [req('query', 'Query', { in: 'query' }), limit('per_page', 'Limit', 5), q('orientation', 'Orientation', { type: 'select', options: ['landscape', 'portrait', 'squarish'] })], simplify: (b) => ((b as { results?: Record<string, unknown>[] }).results ?? []).map((r) => ({ id: r.id, description: r.alt_description, url: (r.urls as Record<string, string> | undefined)?.regular, link: (r.links as Record<string, string> | undefined)?.html })) },
    ],
  },
  {
    key: 'youtube',
    name: 'YouTube',
    category: 'Content',
    color: '#FF0000',
    description: 'Search videos and read channel uploads.',
    baseUrl: 'https://www.googleapis.com/youtube/v3',
    auth: { kind: 'custom', query: { key: '{cred.apiKey}' } },
    credential: { apiKey: 'API key' },
    operations: [
      { key: 'search', name: 'Search videos', description: 'Search or list a channel’s latest videos.', method: 'GET', path: '/search', constQuery: { part: 'snippet', type: 'video' }, params: [q('q', 'Query'), q('channelId', 'Channel ID'), q('order', 'Order', { type: 'select', options: ['date', 'relevance', 'viewCount', 'rating'], default: 'date' }), limit('maxResults', 'Limit', 10)], simplify: first(['items']) },
      { key: 'video', name: 'Get video stats', description: 'Views, likes and comments.', method: 'GET', path: '/videos', constQuery: { part: 'snippet,statistics' }, params: [req('id', 'Video ID', { in: 'query' })], simplify: first(['items', 0]) },
    ],
  },
];

/* ── helpers used by build/simplify ─────────────────────────── */

function md5(s: string): string {
  return createHash('md5').update(s).digest('hex');
}

function splitList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  return String(v ?? '')
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function toArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(t);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        /* fall through */
      }
    }
    return splitList(t);
  }
  return v === undefined || v === null || v === '' ? [] : [v];
}

function pick(body: unknown, keys: string[]): Record<string, unknown> {
  const src = (body ?? {}) as Record<string, unknown>;
  return Object.fromEntries(keys.filter((k) => k in src).map((k) => [k, src[k]]));
}

function paragraphs(text: string) {
  return text
    .split(/\n{2,}/)
    .filter((t) => t.trim())
    .map((t) => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: t.slice(0, 2000) } }] } }));
}

function adf(text: string) {
  return {
    type: 'doc',
    version: 1,
    content: text
      .split(/\n{2,}/)
      .filter((t) => t.trim())
      .map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })),
  };
}

function rowsToObjects(values: unknown[][] | undefined): unknown {
  if (!values || values.length === 0) return [];
  const [header, ...rows] = values;
  const keys = (header ?? []).map((h, i) => String(h || `col${i + 1}`));
  return rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ''])));
}

function decodeBase64(s: string | undefined): string | undefined {
  return s ? Buffer.from(s.replace(/\n/g, ''), 'base64').toString('utf8') : undefined;
}

function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);
}

function rawEmail(v: Record<string, unknown>): string {
  const subject = `=?UTF-8?B?${Buffer.from(String(v.subject ?? '')).toString('base64')}?=`;
  const lines = [
    `To: ${v.to}`,
    ...(v.cc ? [`Cc: ${v.cc}`] : []),
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    `Content-Type: ${v.html === true ? 'text/html' : 'text/plain'}; charset="UTF-8"`,
    '',
    String(v.body ?? ''),
  ];
  return Buffer.from(lines.join('\r\n')).toString('base64url');
}

const APP_INDEX = new Map(AUTOMATION_APPS.map((a) => [a.key, a]));

export function findApp(key: string): AppDefinition | undefined {
  return APP_INDEX.get(key);
}

/** JSON-safe catalog for the UI (functions stripped). */
export function publicAppCatalog() {
  return AUTOMATION_APPS.map((a) => ({
    key: a.key,
    name: a.name,
    category: a.category,
    color: a.color,
    description: a.description,
    docsUrl: a.docsUrl ?? null,
    auth: a.auth.kind,
    credential: a.credential ?? {},
    operations: a.operations.map((o) => ({
      key: o.key,
      name: o.name,
      description: o.description,
      method: o.method,
      params: o.params.map((prm) => ({
        key: prm.key,
        label: prm.label,
        type: prm.type ?? 'string',
        required: prm.required === true,
        placeholder: prm.placeholder ?? null,
        hint: prm.hint ?? null,
        options: prm.options ?? null,
        default: prm.default ?? null,
      })),
      hasSimplify: typeof o.simplify === 'function',
    })),
  }));
}
