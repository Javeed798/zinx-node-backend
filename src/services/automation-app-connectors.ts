import { AUTOMATION_APPS, findApp, type AppDefinition, type AppOperation, type AppParam } from '../catalog/automation-apps.js';
import type { WorkflowGraph } from '../dtos/automation.schema.js';
import { renderValue } from './automation-expressions.js';

type GraphNode = WorkflowGraph['nodes'][number] & { data?: Record<string, unknown> };
type RunJson = Record<string, unknown>;
type Secret = Record<string, unknown>;

export type AppConnectorDeps = {
  resolveCredential?: (credentialId: string) => Promise<Secret | null>;
  fetchImpl?: typeof fetch;
};

export type AppRequest = { method: string; url: string; headers: Record<string, string>; body?: string };

const APP_PREFIX = 'app.';
const MAX_RESPONSE_CHARS = 2_000_000;

export function isAppNode(type: string): boolean {
  return type.startsWith(APP_PREFIX) && findApp(type.slice(APP_PREFIX.length)) !== undefined;
}

function credValue(cred: Secret | null, field: string): string {
  const v = cred?.[field];
  return typeof v === 'string' ? v : '';
}

/** True when a template only had credential placeholders and they all resolved empty. */
function credentialMissing(template: string, cred: Secret | null): boolean {
  if (!template.includes('{cred.')) return false;
  return fillCredential(template, cred).trim() === template.replace(/\{cred\.[^}]+\}/g, '').trim();
}

/** Replaces `{cred.field}` / `{cred.field|fallback}`. */
export function fillCredential(template: string, cred: Secret | null): string {
  return template.replace(/\{cred\.([A-Za-z]+)(?:\|([^}]*))?\}/g, (_m, field: string, fallback?: string) => {
    const v = credValue(cred, field).trim();
    return v || fallback || '';
  });
}

function coerce(param: AppParam, raw: unknown): unknown {
  if (raw === undefined || raw === null || raw === '') return undefined;
  switch (param.type) {
    case 'number': {
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    }
    case 'boolean':
      return raw === true || raw === 'true' || raw === 1 || raw === '1';
    case 'json':
      if (typeof raw !== 'string') return raw;
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error(`"${param.label}" must be valid JSON`);
      }
    case 'list':
      if (Array.isArray(raw)) return raw;
      if (typeof raw === 'string' && raw.trim().startsWith('[')) {
        try {
          return JSON.parse(raw);
        } catch {
          /* fall back to splitting */
        }
      }
      return String(raw)
        .split(/[,;\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
    default:
      return typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
  }
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  if (path === '$') {
    if (value && typeof value === 'object' && !Array.isArray(value)) Object.assign(target, value);
    return;
  }
  const parts = path.split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i]!;
    if (parts[i + 1] === '$') {
      const next = (cur[k] ?? {}) as Record<string, unknown>;
      if (value && typeof value === 'object' && !Array.isArray(value)) Object.assign(next, value);
      cur[k] = next;
      return;
    }
    if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

function encodeForm(body: Record<string, unknown>): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((item, i) => out.append(`${k}[${i}]`, String(item)));
    else if (typeof v === 'object') {
      for (const [sub, sv] of Object.entries(v as Record<string, unknown>)) {
        if (sv !== undefined && sv !== null) out.append(`${k}[${sub}]`, String(sv));
      }
    } else out.append(k, String(v));
  }
  return out.toString();
}

function prune(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(prune);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = prune(v);
    }
    return out;
  }
  return value;
}

/** Resolves expressions in node params and coerces them per the operation schema. */
export function resolveParams(op: AppOperation, raw: Record<string, unknown>, json: RunJson): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const param of op.params) {
    let v = raw[param.key];
    if (v === undefined || v === '') v = param.default;
    if (typeof v === 'string') v = renderValue(v, json);
    const coerced = coerce(param, v);
    if (coerced === undefined && param.required) throw new Error(`"${param.label}" is required`);
    if (coerced !== undefined) values[param.key] = coerced;
  }
  return values;
}

/** Builds the HTTP request for an operation; exported for tests and request previews. */
export function buildAppRequest(app: AppDefinition, op: AppOperation, values: Record<string, unknown>, cred: Secret | null): AppRequest {
  const isRead = op.method === 'GET' || op.method === 'DELETE';
  const headers: Record<string, string> = { Accept: 'application/json', ...(app.headers ?? {}), ...(op.headers ?? {}) };
  const query = new URLSearchParams();
  let body: Record<string, unknown> = { ...(op.constBody ?? {}) };
  const variables: Record<string, unknown> = {};
  let rawText: string | undefined;
  const pathValues: Record<string, string> = { ...(op.pathValues?.(values) ?? {}) };

  for (const [k, v] of Object.entries(op.constQuery ?? {})) query.set(k, v);

  for (const param of op.params) {
    const v = values[param.key];
    if (v === undefined) continue;
    const where = param.in ?? (op.path.includes(`{${param.key}`) ? 'path' : isRead ? 'query' : 'body');
    if (where === 'none') continue;
    if (where === 'path') pathValues[param.key] = String(v);
    else if (where === 'query') query.set(param.key, Array.isArray(v) ? v.join(',') : String(v));
    else if (where === 'header') headers[param.key] = String(v);
    else if (where === 'variables') setPath(variables, param.to ?? param.key, v);
    else if (op.bodyType === 'text') rawText = String(v);
    else setPath(body, param.to ?? param.key, v);
  }

  // Auth
  const auth = app.auth;
  if (auth.kind === 'bearer') {
    const token = credValue(cred, auth.field ?? 'apiKey');
    if (!token) throw new Error(`${app.name} needs a connection with ${app.credential?.[auth.field ?? 'apiKey'] ?? 'an API key'}`);
    headers.Authorization = `Bearer ${token}`;
  } else if (auth.kind === 'basic') {
    const user = credValue(cred, auth.user);
    const pass = credValue(cred, auth.pass);
    if (!user && !pass) throw new Error(`${app.name} needs a connection`);
    headers.Authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  } else if (auth.kind === 'custom') {
    for (const [k, t] of Object.entries(auth.headers ?? {})) {
      if (!credentialMissing(t, cred)) headers[k] = fillCredential(t, cred);
    }
    for (const [k, t] of Object.entries(auth.query ?? {})) {
      if (!credentialMissing(t, cred)) query.set(k, fillCredential(t, cred));
    }
    for (const [k, t] of Object.entries(auth.body ?? {})) {
      if (!credentialMissing(t, cred)) body[k] = fillCredential(t, cred);
    }
  }

  if (op.graphql) body = { query: op.graphql, variables };
  if (op.build) body = (op.build(values, body) ?? {}) as Record<string, unknown>;

  const path = fillCredential(op.path, cred).replace(/\{([A-Za-z0-9_]+)(\*)?\}/g, (_m, key: string, raw?: string) => {
    const v = pathValues[key];
    if (v === undefined) return '';
    return raw ? v : encodeURIComponent(v);
  });
  const base = fillCredential(app.baseUrl, cred).replace(/\/+$/, '');
  if (app.baseUrl.includes('{cred.') && !base.startsWith('http')) {
    throw new Error(`${app.name} connection is missing ${app.credential?.baseUrl ?? 'its base URL'}`);
  }
  let url = base ? `${base}${path.startsWith('/') || path.startsWith('?') ? '' : '/'}${path}` : path;
  if (!/^https?:\/\//.test(url)) throw new Error(`${app.name}: request URL must start with http(s)://`);
  const qs = query.toString();
  if (qs) url += (url.includes('?') ? (url.endsWith('?') || url.endsWith('&') ? '' : '&') : '?') + qs;
  url = url.replace(/\?$/, '');

  const req: AppRequest = { method: op.method, url, headers };
  if (!isRead || op.method === 'DELETE') {
    if (op.bodyType === 'text') {
      if (rawText !== undefined) {
        req.body = rawText;
        headers['Content-Type'] = 'text/plain; charset=utf-8';
      }
    } else if (op.bodyType === 'form') {
      const encoded = encodeForm(prune(body) as Record<string, unknown>);
      if (encoded) {
        req.body = encoded;
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }
    } else if (Object.keys(body).length > 0 || op.graphql) {
      req.body = JSON.stringify(prune(body));
      headers['Content-Type'] = 'application/json';
    }
  }
  if (op.method === 'DELETE' && !req.body) delete headers['Content-Type'];
  return req;
}

function errorMessage(body: unknown, fallback: string): string {
  if (typeof body === 'string') return body.slice(0, 300) || fallback;
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const nested = b.error && typeof b.error === 'object' ? (b.error as Record<string, unknown>).message : undefined;
    const candidates = [nested, b.message, b.error_description, b.error, b.detail, b.errors];
    for (const c of candidates) {
      if (typeof c === 'string' && c) return c.slice(0, 300);
      if (Array.isArray(c) && c.length) return JSON.stringify(c).slice(0, 300);
    }
  }
  return fallback;
}

export async function runAppNode(
  node: GraphNode,
  type: string,
  json: RunJson,
  deps: AppConnectorDeps,
): Promise<{ json: RunJson; output: unknown }> {
  const app = findApp(type.slice(APP_PREFIX.length));
  if (!app) throw new Error(`Unknown app ${type}`);
  const data = node.data ?? {};
  const opKey = typeof data.operation === 'string' ? data.operation : app.operations[0]?.key;
  const op = app.operations.find((o) => o.key === opKey);
  if (!op) throw new Error(`${app.name}: choose an operation`);

  const credId = typeof data.credentialId === 'string' && data.credentialId ? data.credentialId : null;
  let cred: Secret | null = null;
  if (credId) {
    if (!deps.resolveCredential) throw new Error('Credentials are not available for this run');
    cred = await deps.resolveCredential(credId);
    if (!cred) throw new Error(`${app.name}: connection not found`);
  } else if (app.auth.kind !== 'none' && app.credential && Object.keys(app.credential).length > 0) {
    const optional = Object.values(app.credential).every((label) => /optional/i.test(label));
    if (!optional) throw new Error(`${app.name}: pick a connection`);
  }

  const values = resolveParams(op, (data.params ?? {}) as Record<string, unknown>, json);
  const request = buildAppRequest(app, op, values, cred);
  const doFetch = deps.fetchImpl ?? fetch;
  const res = await doFetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: AbortSignal.timeout(30_000),
  });
  const text = (await res.text()).slice(0, MAX_RESPONSE_CHARS);
  let body: unknown = text;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      /* keep text */
    }
  } else body = null;

  if (!res.ok) throw new Error(`${app.name} ${op.name} failed (${res.status}): ${errorMessage(body, res.statusText)}`);
  if (app.okField && body && typeof body === 'object' && (body as Record<string, unknown>)[app.okField] === false) {
    throw new Error(`${app.name} ${op.name} failed: ${errorMessage(body, 'request rejected')}`);
  }
  if (op.graphql && body && typeof body === 'object' && Array.isArray((body as { errors?: unknown[] }).errors)) {
    const errs = (body as { errors: { message?: string }[] }).errors;
    if (errs.length) throw new Error(`${app.name} ${op.name} failed: ${errs.map((e) => e.message).join('; ').slice(0, 300)}`);
  }

  const simplifyOn = data.simplify !== false;
  const result = simplifyOn && op.simplify ? op.simplify(body) : body;
  const key = typeof data.targetKey === 'string' && data.targetKey.trim() ? data.targetKey.trim() : app.key;
  return {
    json: { ...json, [key]: result },
    output: { app: app.key, operation: op.key, status: res.status, method: request.method, url: redactUrl(request.url), [key]: result },
  };
}

function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const k of ['key', 'token', 'api_key', 'api_token', 'appid', 'apikey']) {
      if (u.searchParams.has(k)) u.searchParams.set(k, '•••');
    }
    return u.toString();
  } catch {
    return url;
  }
}

/** Node catalog entries — one per app; the operation is picked inside the step. */
export function appNodeCatalog() {
  return AUTOMATION_APPS.map((a) => ({
    type: `${APP_PREFIX}${a.key}`,
    label: a.name,
    group: `Apps · ${a.category}`,
    description: `${a.description} (${a.operations.length} actions)`,
  }));
}
