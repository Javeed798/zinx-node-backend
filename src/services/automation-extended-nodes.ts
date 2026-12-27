import { createHmac } from 'node:crypto';

import type { WorkflowGraph } from '../dtos/automation.schema.js';
import { aiCredFromSecret, chatCompletion } from './automation-ai.js';
import { extractHtml, parseCsv, stringifyCsv } from './automation-data-nodes.js';
import { evaluateCondition, formatDate, renderValue } from './automation-expressions.js';
import { applyHttpCredential } from './automation-oauth.js';

type GraphNode = WorkflowGraph['nodes'][number] & { data?: Record<string, unknown> };
type RunJson = Record<string, unknown>;

export type KeyValueStore = {
  get: (namespace: string, key: string) => Promise<unknown>;
  set: (namespace: string, key: string, value: unknown, ttlSeconds?: number | null) => Promise<void>;
  delete: (namespace: string, key: string) => Promise<boolean>;
  increment: (namespace: string, key: string, by: number, ttlSeconds?: number | null) => Promise<number>;
  /** Appends to a list value and returns the whole list. */
  append: (namespace: string, key: string, value: unknown, maxLength?: number) => Promise<unknown[]>;
};

export type ExtendedNodeDeps = {
  workflowId?: string;
  kv?: KeyValueStore;
  resolveCredential?: (credentialId: string) => Promise<Record<string, unknown> | null>;
  runCustomConnector?: (
    connectorId: string,
    operationKey: string,
    payload: Record<string, unknown>,
  ) => Promise<{ status: number; body: unknown }>;
};

export type ExtendedOutcome = {
  json: RunJson;
  items?: unknown[];
  /**
   * Output handle. A leading `?` means "only edges on this handle" so a branch can stop
   * cleanly (filtered, duplicate, rate limited) instead of falling back to default edges.
   */
  handle: string | null;
  output?: unknown;
};

export const EXTENDED_NODE_TYPES = [
  'action.storage',
  'action.digest',
  'flow.dedupe',
  'flow.filter',
  'flow.lookup',
  'flow.rateLimit',
  'action.format.text',
  'action.format.number',
  'action.format.date',
  'action.rss.read',
  'action.validate',
  'ai.chain.classify',
  'ai.chain.translate',
  'action.graphql',
  'action.crypto.hmac',
  'action.crypto.jwt',
  'action.custom.call',
  'action.csv.parse',
  'action.csv.stringify',
  'action.html.extract',
] as const;

const EXTENDED = new Set<string>(EXTENDED_NODE_TYPES);

export function isExtendedNode(type: string): boolean {
  return EXTENDED.has(type);
}

function data(node: GraphNode): Record<string, unknown> {
  return node.data ?? {};
}

function text(node: GraphNode, json: RunJson, field: string, fallback = ''): string {
  const raw = data(node)[field];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = typeof raw === 'string' ? renderValue(raw, json) : raw;
  if (value === undefined || value === null) return fallback;
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function value(node: GraphNode, json: RunJson, field: string): unknown {
  const raw = data(node)[field];
  return typeof raw === 'string' ? renderValue(raw, json) : raw;
}

function num(node: GraphNode, json: RunJson, field: string, fallback: number): number {
  const n = Number(text(node, json, field, ''));
  return Number.isFinite(n) && text(node, json, field, '') !== '' ? n : fallback;
}

function target(node: GraphNode, fallback: string): string {
  const raw = data(node).targetKey;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
}

function requireKv(deps: ExtendedNodeDeps): KeyValueStore {
  if (!deps.kv) throw new Error('Workspace storage is not available for this run');
  return deps.kv;
}

function scopedNamespace(node: GraphNode, deps: ExtendedNodeDeps, prefix: string): string {
  const shared = data(node).scope === 'workspace';
  return shared ? `${prefix}:shared` : `${prefix}:${deps.workflowId ?? 'adhoc'}:${node.id}`;
}

/* ── Formatter: text ─────────────────────────────────────────────── */

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const URL_RE = /https?:\/\/[^\s<>"')]+/i;
const PHONE_RE = /\+?\d[\d\s().-]{6,}\d/;
const NUMBER_RE = /-?\d+(?:[.,]\d+)*(?:\.\d+)?/;

export function formatText(op: string, input: string, args: Record<string, string>): unknown {
  switch (op) {
    case 'upper':
      return input.toUpperCase();
    case 'lower':
      return input.toLowerCase();
    case 'title':
      return input.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase());
    case 'capitalize':
      return input.charAt(0).toUpperCase() + input.slice(1);
    case 'trim':
      return input.trim();
    case 'squish':
      return input.replace(/\s+/g, ' ').trim();
    case 'truncate': {
      const len = Math.max(1, Number(args.length ?? 100) || 100);
      return input.length > len ? `${input.slice(0, len)}${args.suffix ?? '…'}` : input;
    }
    case 'replace':
      return args.find ? input.split(args.find).join(args.replaceWith ?? '') : input;
    case 'regexReplace':
      return args.pattern ? input.replace(new RegExp(args.pattern, 'g'), args.replaceWith ?? '') : input;
    case 'extractEmail':
      return input.match(EMAIL_RE)?.[0] ?? null;
    case 'extractUrl':
      return input.match(URL_RE)?.[0] ?? null;
    case 'extractPhone':
      return input.match(PHONE_RE)?.[0]?.trim() ?? null;
    case 'extractNumber': {
      const m = input.match(NUMBER_RE)?.[0];
      return m === undefined ? null : Number(m.replace(/,/g, ''));
    }
    case 'extractPattern': {
      if (!args.pattern) return null;
      const m = input.match(new RegExp(args.pattern));
      return m ? (m[1] ?? m[0]) : null;
    }
    case 'split': {
      const sep = args.separator ?? ',';
      return input.split(sep).map((s) => s.trim()).filter(Boolean);
    }
    case 'splitName': {
      const parts = input.trim().split(/\s+/);
      const first = parts.shift() ?? '';
      return { firstName: first, lastName: parts.join(' ') };
    }
    case 'wordCount':
      return input.trim() ? input.trim().split(/\s+/).length : 0;
    case 'length':
      return input.length;
    case 'slugify':
      return input
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    case 'stripHtml':
      return input
        .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .trim();
    case 'urlEncode':
      return encodeURIComponent(input);
    case 'urlDecode':
      return decodeURIComponent(input);
    case 'defaultValue':
      return input.trim() === '' ? (args.fallback ?? '') : input;
    case 'template':
      return input;
    default:
      throw new Error(`Unknown text operation: ${op}`);
  }
}

/* ── Formatter: numbers ──────────────────────────────────────────── */

/** Safe arithmetic: numbers, + - * / % ^, parentheses, and min/max/round/abs/floor/ceil/sqrt. */
export function evaluateFormula(source: string): number {
  const tokens = source.match(/\d+(?:\.\d+)?(?:e[+-]?\d+)?|[a-z]+|[-+*/%^(),]/gi) ?? [];
  const compact = source.replace(/\s+/g, '');
  if (tokens.join('') !== compact) throw new Error(`Formula has unsupported characters: ${source}`);
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  const FUNCS: Record<string, (...a: number[]) => number> = {
    min: Math.min,
    max: Math.max,
    abs: Math.abs,
    floor: Math.floor,
    ceil: Math.ceil,
    sqrt: Math.sqrt,
    round: (n, d = 0) => Math.round(n * 10 ** d) / 10 ** d,
  };
  const primary = (): number => {
    const t = take();
    if (t === undefined) throw new Error('Formula ended unexpectedly');
    if (t === '(') {
      const v = expr();
      if (take() !== ')') throw new Error('Missing closing parenthesis');
      return v;
    }
    if (t === '-') return -primary();
    if (t === '+') return primary();
    if (/^[a-z]+$/i.test(t)) {
      const fn = FUNCS[t.toLowerCase()];
      if (!fn || take() !== '(') throw new Error(`Unknown function: ${t}`);
      const args: number[] = [];
      if (peek() !== ')') {
        args.push(expr());
        while (peek() === ',') {
          take();
          args.push(expr());
        }
      }
      if (take() !== ')') throw new Error('Missing closing parenthesis');
      return fn(...args);
    }
    const n = Number(t);
    if (!Number.isFinite(n)) throw new Error(`Not a number: ${t}`);
    return n;
  };
  const power = (): number => {
    const base = primary();
    if (peek() === '^') {
      take();
      return base ** power();
    }
    return base;
  };
  const term = (): number => {
    let v = power();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = take();
      const r = power();
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  };
  const expr = (): number => {
    let v = term();
    while (peek() === '+' || peek() === '-') {
      const op = take();
      const r = term();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  };
  const result = expr();
  if (pos < tokens.length) throw new Error(`Unexpected "${tokens[pos]}" in formula`);
  return result;
}

function toNumber(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  const cleaned = String(raw ?? '').replace(/[^0-9.eE+-]/g, '');
  const n = Number(cleaned);
  if (cleaned === '' || !Number.isFinite(n)) throw new Error(`"${String(raw)}" is not a number`);
  return n;
}

export function formatNumber(op: string, input: unknown, args: Record<string, string>): unknown {
  const decimals = args.decimals === undefined || args.decimals === '' ? 2 : Number(args.decimals);
  switch (op) {
    case 'formula':
      return evaluateFormula(String(input));
    case 'parse':
      return toNumber(input);
    case 'round':
      return Math.round(toNumber(input) * 10 ** decimals) / 10 ** decimals;
    case 'floor':
      return Math.floor(toNumber(input));
    case 'ceil':
      return Math.ceil(toNumber(input));
    case 'currency':
      return new Intl.NumberFormat(args.locale || 'en-US', {
        style: 'currency',
        currency: (args.currency || 'USD').toUpperCase(),
        maximumFractionDigits: decimals,
      }).format(toNumber(input));
    case 'percent':
      return new Intl.NumberFormat(args.locale || 'en-US', {
        style: 'percent',
        maximumFractionDigits: decimals,
      }).format(toNumber(input));
    case 'locale':
      return new Intl.NumberFormat(args.locale || 'en-US', { maximumFractionDigits: decimals }).format(
        toNumber(input),
      );
    case 'compact':
      return new Intl.NumberFormat(args.locale || 'en-US', { notation: 'compact' }).format(toNumber(input));
    case 'random': {
      const min = Number(args.min ?? 0);
      const max = Number(args.max ?? 100);
      return Math.floor(Math.random() * (max - min + 1)) + min;
    }
    default:
      throw new Error(`Unknown number operation: ${op}`);
  }
}

/* ── Formatter: dates ────────────────────────────────────────────── */

const UNIT_MS: Record<string, number> = {
  seconds: 1_000,
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
  weeks: 604_800_000,
};

function parseDate(raw: unknown): Date {
  if (raw instanceof Date) return raw;
  const s = String(raw ?? '').trim();
  const d = s === '' || s === 'now' ? new Date() : /^\d{10,13}$/.test(s) ? new Date(Number(s.length === 10 ? `${s}000` : s)) : new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error(`"${s}" is not a date`);
  return d;
}

function shift(d: Date, amount: number, unit: string): Date {
  if (unit === 'months' || unit === 'years') {
    const next = new Date(d);
    next.setUTCMonth(next.getUTCMonth() + amount * (unit === 'years' ? 12 : 1));
    return next;
  }
  return new Date(d.getTime() + amount * (UNIT_MS[unit] ?? UNIT_MS.days!));
}

function startOf(d: Date, unit: string): Date {
  const r = new Date(d);
  if (unit === 'hour') r.setUTCMinutes(0, 0, 0);
  else if (unit === 'week') {
    r.setUTCHours(0, 0, 0, 0);
    r.setUTCDate(r.getUTCDate() - ((r.getUTCDay() + 6) % 7));
  } else if (unit === 'month') {
    r.setUTCHours(0, 0, 0, 0);
    r.setUTCDate(1);
  } else if (unit === 'year') {
    r.setUTCHours(0, 0, 0, 0);
    r.setUTCMonth(0, 1);
  } else r.setUTCHours(0, 0, 0, 0);
  return r;
}

export function formatDateOp(op: string, input: unknown, args: Record<string, string>): unknown {
  const d = parseDate(input);
  const amount = Number(args.amount ?? 1) || 0;
  const unit = args.unit || 'days';
  switch (op) {
    case 'format':
      return formatDate(d, args.pattern || 'YYYY-MM-DD');
    case 'iso':
      return d.toISOString();
    case 'unix':
      return Math.floor(d.getTime() / 1000);
    case 'add':
      return shift(d, amount, unit).toISOString();
    case 'subtract':
      return shift(d, -amount, unit).toISOString();
    case 'startOf':
      return startOf(d, args.period || 'day').toISOString();
    case 'diff': {
      const other = parseDate(args.compareTo || 'now');
      const ms = other.getTime() - d.getTime();
      if (unit === 'months') return (other.getUTCFullYear() - d.getUTCFullYear()) * 12 + other.getUTCMonth() - d.getUTCMonth();
      return Math.round((ms / (UNIT_MS[unit] ?? UNIT_MS.days!)) * 100) / 100;
    }
    case 'timezone':
      return new Intl.DateTimeFormat(args.locale || 'en-GB', {
        timeZone: args.timezone || 'UTC',
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(d);
    case 'weekday':
      return new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: args.timezone || 'UTC' }).format(d);
    case 'isWeekend': {
      const day = d.getUTCDay();
      return day === 0 || day === 6;
    }
    case 'businessDaysAdd': {
      let left = Math.max(0, Math.trunc(amount));
      const r = new Date(d);
      while (left > 0) {
        r.setUTCDate(r.getUTCDate() + 1);
        const day = r.getUTCDay();
        if (day !== 0 && day !== 6) left--;
      }
      return r.toISOString();
    }
    default:
      throw new Error(`Unknown date operation: ${op}`);
  }
}

/* ── RSS / Atom ──────────────────────────────────────────────────── */

function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function tag(block: string, name: string): string | null {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? decodeEntities(m[1]!) : null;
}

export function parseFeed(xml: string): Record<string, unknown>[] {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
  return blocks.map((b) => {
    const atomLink = b.match(/<link[^>]*href="([^"]+)"/i)?.[1];
    return {
      title: tag(b, 'title') ?? '',
      link: tag(b, 'link') || atomLink || '',
      guid: tag(b, 'guid') ?? tag(b, 'id') ?? atomLink ?? tag(b, 'link') ?? '',
      publishedAt: tag(b, 'pubDate') ?? tag(b, 'published') ?? tag(b, 'updated') ?? null,
      summary: tag(b, 'description') ?? tag(b, 'summary') ?? tag(b, 'content') ?? '',
      author: tag(b, 'author') ?? tag(b, 'dc:creator') ?? null,
    };
  });
}

/* ── Validation ──────────────────────────────────────────────────── */

type ValidationRule = { field?: string; rule?: string; value?: string; message?: string };

function checkRule(actual: unknown, rule: string, arg: string | undefined): boolean {
  const s = actual === undefined || actual === null ? '' : String(actual);
  switch (rule) {
    case 'required':
      return s.trim() !== '';
    case 'email':
      return s === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
    case 'url':
      return s === '' || /^https?:\/\/\S+$/i.test(s);
    case 'number':
      return s === '' || Number.isFinite(Number(s));
    case 'integer':
      return s === '' || Number.isInteger(Number(s));
    case 'date':
      return s === '' || !Number.isNaN(new Date(s).getTime());
    case 'phone':
      return s === '' || /^\+?[\d\s().-]{7,}$/.test(s);
    case 'minLength':
      return s.length >= Number(arg ?? 0);
    case 'maxLength':
      return s.length <= Number(arg ?? Infinity);
    case 'min':
      return s === '' || Number(s) >= Number(arg);
    case 'max':
      return s === '' || Number(s) <= Number(arg);
    case 'oneOf':
      return s === '' || (arg ?? '').split(',').map((v) => v.trim()).includes(s);
    case 'pattern':
      return s === '' || new RegExp(arg ?? '').test(s);
    default:
      return true;
  }
}

/* ── AI helpers ──────────────────────────────────────────────────── */

/** Picks the category whose words appear most often in the text; empty when nothing matches. */
export function keywordClassify(input: string, categories: string[]): string {
  const hay = input.toLowerCase();
  let best = '';
  let bestScore = 0;
  for (const c of categories) {
    const words = c.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    const score = words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0);
    if (score > bestScore) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}

async function aiFor(node: GraphNode, deps: ExtendedNodeDeps) {
  const credId = typeof node.data?.credentialId === 'string' ? node.data.credentialId : null;
  if (!credId || !deps.resolveCredential) throw new Error('AI step requires an AI model credential');
  const cred = aiCredFromSecret(await deps.resolveCredential(credId));
  if (!cred) throw new Error('Selected credential is not an AI model connection');
  return cred;
}

function argMap(node: GraphNode, json: RunJson, keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = text(node, json, k, '');
    if (v !== '') out[k] = v;
  }
  return out;
}

/* ── Runner ──────────────────────────────────────────────────────── */

export async function runExtendedNode(
  node: GraphNode,
  type: string,
  json: RunJson,
  deps: ExtendedNodeDeps,
): Promise<ExtendedOutcome> {
  switch (type) {
    case 'action.storage': {
      const kv = requireKv(deps);
      const op = String(data(node).operation ?? 'get');
      const ns = text(node, json, 'namespace', 'default');
      const key = text(node, json, 'key', '');
      if (!key) throw new Error('Storage key is required');
      const ttlMinutes = num(node, json, 'ttlMinutes', 0);
      const ttl = ttlMinutes > 0 ? ttlMinutes * 60 : null;
      const out = target(node, 'stored');
      let result: unknown;
      if (op === 'set') {
        result = value(node, json, 'value');
        await kv.set(ns, key, result ?? null, ttl);
      } else if (op === 'increment') {
        result = await kv.increment(ns, key, num(node, json, 'by', 1), ttl);
      } else if (op === 'append') {
        result = await kv.append(ns, key, value(node, json, 'value') ?? null, num(node, json, 'maxLength', 1000));
      } else if (op === 'delete') {
        result = await kv.delete(ns, key);
      } else if (op === 'get') {
        result = await kv.get(ns, key);
        if (result === undefined) result = value(node, json, 'defaultValue') ?? null;
      } else {
        throw new Error(`Unknown storage operation: ${op}`);
      }
      return { json: { ...json, [out]: result }, handle: null, output: { operation: op, key, [out]: result } };
    }

    case 'action.digest': {
      const kv = requireKv(deps);
      const ns = scopedNamespace(node, deps, 'digest');
      const key = text(node, json, 'digestKey', 'default');
      const entry = value(node, json, 'value') ?? json;
      const list = await kv.append(ns, key, entry, 5_000);
      const startedKey = `${key}:startedAt`;
      let startedAt = (await kv.get(ns, startedKey)) as string | undefined;
      if (!startedAt) {
        startedAt = new Date().toISOString();
        await kv.set(ns, startedKey, startedAt);
      }
      const releaseCount = num(node, json, 'releaseCount', 10);
      const releaseMinutes = num(node, json, 'releaseAfterMinutes', 0);
      const ageMinutes = (Date.now() - new Date(startedAt).getTime()) / 60_000;
      const release =
        (releaseCount > 0 && list.length >= releaseCount) || (releaseMinutes > 0 && ageMinutes >= releaseMinutes);
      if (!release) {
        return {
          json,
          handle: '?collecting',
          output: { released: false, collected: list.length, releaseCount, startedAt },
        };
      }
      await kv.delete(ns, key);
      await kv.delete(ns, startedKey);
      const sep = text(node, json, 'separator', '\n').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
      const digestText = list.map((i) => (typeof i === 'object' ? JSON.stringify(i) : String(i))).join(sep);
      const out = target(node, 'digest');
      return {
        json: { ...json, [out]: { items: list, count: list.length, text: digestText, startedAt } },
        items: list,
        handle: 'released',
        output: { released: true, count: list.length },
      };
    }

    case 'flow.dedupe': {
      const kv = requireKv(deps);
      const ns = scopedNamespace(node, deps, 'dedupe');
      const key = text(node, json, 'dedupeKey', '');
      if (!key) throw new Error('Choose the value that identifies a duplicate (e.g. {{ $json.email }})');
      const ttlDays = num(node, json, 'rememberDays', 30);
      const seen = await kv.get(ns, key);
      if (seen !== undefined) {
        return { json, handle: '?duplicate', output: { duplicate: true, key, firstSeenAt: seen } };
      }
      await kv.set(ns, key, new Date().toISOString(), ttlDays > 0 ? ttlDays * 86_400 : null);
      return { json, handle: 'new', output: { duplicate: false, key } };
    }

    case 'flow.filter': {
      const conditions = Array.isArray(data(node).conditions)
        ? (data(node).conditions as { field?: string; operator?: string; value?: unknown }[])
        : [];
      const combinator = data(node).combinator === 'or' ? 'or' : 'and';
      const checks = conditions.map((c) => {
        const field = String(c.field ?? '');
        const actual = field.includes('{{') ? renderValue(field, json) : renderValue(`{{ ${field} }}`, json);
        const expected = typeof c.value === 'string' ? renderValue(c.value, json) : c.value;
        return { field, operator: c.operator ?? 'equals', pass: evaluateCondition(actual, c.operator ?? 'equals', expected) };
      });
      const pass =
        checks.length === 0 ? true : combinator === 'or' ? checks.some((c) => c.pass) : checks.every((c) => c.pass);
      return { json, handle: pass ? null : '?filtered', output: { passed: pass, checks } };
    }

    case 'flow.lookup': {
      const key = text(node, json, 'lookupKey', '');
      const rows = Array.isArray(data(node).table) ? (data(node).table as { key?: string; value?: string }[]) : [];
      const insensitive = data(node).caseSensitive !== true;
      const norm = (s: string) => (insensitive ? s.trim().toLowerCase() : s.trim());
      const hit = rows.find((r) => norm(String(r.key ?? '')) === norm(key));
      const out = target(node, 'lookup');
      const result = hit ? renderValue(String(hit.value ?? ''), json) : value(node, json, 'fallback') ?? null;
      return { json: { ...json, [out]: result }, handle: hit ? 'found' : 'notFound', output: { key, matched: !!hit, [out]: result } };
    }

    case 'flow.rateLimit': {
      const kv = requireKv(deps);
      const ns = scopedNamespace(node, deps, 'ratelimit');
      const limit = Math.max(1, num(node, json, 'limit', 10));
      const windowMinutes = Math.max(1, num(node, json, 'windowMinutes', 60));
      const bucket = Math.floor(Date.now() / (windowMinutes * 60_000));
      const key = `${text(node, json, 'limitKey', 'all')}:${bucket}`;
      const count = await kv.increment(ns, key, 1, windowMinutes * 60);
      const allowed = count <= limit;
      return {
        json,
        handle: allowed ? 'allowed' : '?limited',
        output: { allowed, count, limit, windowMinutes },
      };
    }

    case 'action.format.text': {
      const op = String(data(node).operation ?? 'trim');
      const input = text(node, json, 'input', '');
      const result = formatText(op, input, argMap(node, json, ['length', 'suffix', 'find', 'replaceWith', 'pattern', 'separator', 'fallback']));
      const out = target(node, 'formatted');
      return { json: { ...json, [out]: result }, handle: null, output: { operation: op, [out]: result } };
    }

    case 'action.format.number': {
      const op = String(data(node).operation ?? 'round');
      const input = op === 'formula' ? text(node, json, 'formula', '0') : value(node, json, 'input');
      const result = formatNumber(op, input, argMap(node, json, ['decimals', 'locale', 'currency', 'min', 'max']));
      const out = target(node, 'number');
      return { json: { ...json, [out]: result }, handle: null, output: { operation: op, [out]: result } };
    }

    case 'action.format.date': {
      const op = String(data(node).operation ?? 'format');
      const input = text(node, json, 'input', 'now');
      const result = formatDateOp(
        op,
        input,
        argMap(node, json, ['pattern', 'amount', 'unit', 'period', 'compareTo', 'timezone', 'locale']),
      );
      const out = target(node, 'date');
      return { json: { ...json, [out]: result }, handle: null, output: { operation: op, [out]: result } };
    }

    case 'action.rss.read': {
      const url = text(node, json, 'url', '');
      if (!/^https?:\/\//i.test(url)) throw new Error('RSS step needs an http(s) feed URL');
      const res = await fetch(url, {
        headers: { Accept: 'application/rss+xml, application/atom+xml, text/xml;q=0.9, */*;q=0.8' },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`Feed returned HTTP ${res.status}`);
      const limit = Math.min(Math.max(num(node, json, 'limit', 20), 1), 200);
      let items = parseFeed(await res.text()).slice(0, limit);
      if (data(node).onlyNew === true && deps.kv) {
        const ns = `rss:${deps.workflowId ?? 'adhoc'}:${node.id}`;
        const fresh: Record<string, unknown>[] = [];
        for (const item of items) {
          const id = String(item.guid || item.link || item.title);
          if ((await deps.kv.get(ns, id)) !== undefined) continue;
          await deps.kv.set(ns, id, true, 90 * 86_400);
          fresh.push(item);
        }
        items = fresh;
      }
      return {
        json: { ...json, items, count: items.length, latest: items[0] ?? null },
        items,
        handle: null,
        output: { count: items.length, latest: items[0] ?? null },
      };
    }

    case 'action.validate': {
      const rules = Array.isArray(data(node).rules) ? (data(node).rules as ValidationRule[]) : [];
      const errors: { field: string; rule: string; message: string }[] = [];
      for (const r of rules) {
        const field = String(r.field ?? '').trim();
        if (!field) continue;
        const actual = renderValue(`{{ ${field.replace(/^\$json\./, '')} }}`, json);
        const rule = String(r.rule ?? 'required');
        if (!checkRule(actual, rule, r.value)) {
          errors.push({ field, rule, message: r.message?.trim() || `${field} failed "${rule}"` });
        }
      }
      const valid = errors.length === 0;
      return {
        json: { ...json, valid, validationErrors: errors },
        handle: valid ? 'valid' : '?invalid',
        output: { valid, errors },
      };
    }

    case 'ai.chain.classify': {
      const categories = String(data(node).categories ?? '')
        .split(/[\n,]/)
        .map((c) => c.trim())
        .filter(Boolean);
      if (categories.length === 0) throw new Error('Add at least one category');
      const input = text(node, json, 'input', JSON.stringify(json));
      const hasModel = typeof node.data?.credentialId === 'string' && node.data.credentialId !== '';
      const extra = text(node, json, 'instructions', '');
      const reply = hasModel
        ? await chatCompletion(
            await aiFor(node, deps),
            `Classify the user text into exactly one of these categories: ${categories.join(' | ')}. Reply with only the category name.${extra ? ` ${extra}` : ''}`,
            input,
          )
        : keywordClassify(input, categories);
      const picked = reply.trim().replace(/^["']|["'.]$/g, '');
      const index = categories.findIndex((c) => c.toLowerCase() === picked.toLowerCase());
      const category = index >= 0 ? categories[index]! : picked || 'other';
      const out = target(node, 'category');
      return {
        json: { ...json, [out]: category },
        handle: index >= 0 ? `case-${index}` : 'default',
        output: { [out]: category, matched: index >= 0 },
      };
    }

    case 'ai.chain.translate': {
      const cred = await aiFor(node, deps);
      const language = text(node, json, 'language', 'English');
      const input = text(node, json, 'input', '');
      const reply = await chatCompletion(
        cred,
        `Translate the user text into ${language}. Keep formatting and placeholders. Reply with only the translation.`,
        input,
      );
      const out = target(node, 'translation');
      return { json: { ...json, [out]: reply.trim() }, handle: null, output: { language, [out]: reply.trim() } };
    }

    case 'action.graphql': {
      const url = text(node, json, 'url', '');
      if (!url.startsWith('http://') && !url.startsWith('https://')) throw new Error('GraphQL node requires an http(s) URL');
      const query = text(node, json, 'query', '');
      if (!query) throw new Error('GraphQL query is required');
      let variables: unknown = data(node).variables ?? {};
      if (typeof variables === 'string') {
        try {
          variables = JSON.parse(String(renderValue(variables, json)));
        } catch {
          variables = {};
        }
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
      const credId = typeof data(node).credentialId === 'string' ? String(data(node).credentialId) : '';
      if (credId && deps.resolveCredential) {
        const cred = await deps.resolveCredential(credId);
        await applyHttpCredential(headers, cred);
        if (!headers.Authorization && typeof cred?.apiKey === 'string') headers.Authorization = `Bearer ${cred.apiKey}`;
      }
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
      if (Array.isArray(body.errors) && body.errors.length > 0) throw new Error('GraphQL returned errors');
      const out = target(node, 'graphql');
      return { json: { ...json, [out]: body.data ?? body }, handle: null, output: body };
    }

    case 'action.crypto.hmac': {
      const secret = text(node, json, 'secret', '');
      const payload = text(node, json, 'payload', JSON.stringify(json));
      const algo = text(node, json, 'algorithm', 'sha256') === 'sha512' ? 'sha512' : 'sha256';
      if (!secret) throw new Error('HMAC secret is required');
      const digest = createHmac(algo, secret).update(payload).digest(text(node, json, 'encoding', 'hex') === 'base64' ? 'base64' : 'hex');
      const out = target(node, 'hmac');
      return { json: { ...json, [out]: digest }, handle: null, output: { [out]: digest, algorithm: algo } };
    }

    case 'action.crypto.jwt': {
      const op = text(node, json, 'operation', 'sign');
      const secret = text(node, json, 'secret', '');
      const out = target(node, 'jwt');
      if (op === 'decode') {
        const token = text(node, json, 'token', '');
        const parts = token.split('.');
        if (parts.length < 2) throw new Error('JWT is not valid');
        const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
        return { json: { ...json, [out]: payload }, handle: null, output: payload };
      }
      if (!secret) throw new Error('JWT secret is required');
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const claimsRaw = data(node).claims;
      const claims =
        typeof claimsRaw === 'string'
          ? (JSON.parse(String(renderValue(claimsRaw, json) ?? '{}')) as Record<string, unknown>)
          : ((claimsRaw as Record<string, unknown>) ?? { ...json });
      const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
      const token = `${header}.${body}.${sig}`;
      return { json: { ...json, [out]: token }, handle: null, output: { [out]: token } };
    }

    case 'action.custom.call': {
      if (!deps.runCustomConnector) throw new Error('Custom connectors are not available for this run');
      const connectorId = text(node, json, 'connectorId', '');
      const operation = text(node, json, 'operation', '');
      if (!connectorId) throw new Error('Pick a custom connector');
      const result = await deps.runCustomConnector(connectorId, operation, json);
      const out = target(node, 'connector');
      return { json: { ...json, [out]: result.body, connectorStatus: result.status }, handle: null, output: result };
    }

    case 'action.csv.parse': {
      const raw = text(node, json, 'source', '') || (typeof json.csv === 'string' ? json.csv : typeof json.body === 'string' ? json.body : '');
      const rows = parseCsv(raw, text(node, json, 'delimiter', ',') || ',');
      const out = target(node, 'rows');
      return { json: { ...json, [out]: rows, rowCount: rows.length }, items: rows, handle: null, output: { [out]: rows, rowCount: rows.length } };
    }

    case 'action.csv.stringify': {
      const field = text(node, json, 'sourceField', 'rows');
      const source = field ? (json[field] ?? json.items ?? json) : json;
      const csv = stringifyCsv(source, text(node, json, 'delimiter', ',') || ',');
      const out = target(node, 'csv');
      return { json: { ...json, [out]: csv }, handle: null, output: { [out]: csv } };
    }

    case 'action.html.extract': {
      const html = text(node, json, 'source', '') || (typeof json.html === 'string' ? json.html : typeof json.body === 'string' ? json.body : '');
      const extracted = extractHtml(html, text(node, json, 'selector', ''));
      const out = target(node, 'extracted');
      return { json: { ...json, [out]: extracted }, handle: null, output: extracted };
    }

    default:
      throw new Error(`Unsupported node type: ${type}`);
  }
}
