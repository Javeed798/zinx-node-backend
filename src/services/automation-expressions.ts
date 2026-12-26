import { AsyncLocalStorage } from 'node:async_hooks';

type RunJson = Record<string, unknown>;

/**
 * Extra references available inside `{{ }}` expressions for the run in progress.
 * Mutated by the executor as nodes finish so later steps can read earlier outputs.
 */
export type ExpressionScope = {
  /** Node outputs keyed by node id and by node label. */
  nodes: Record<string, unknown>;
  trigger: RunJson;
  execution: RunJson;
  workflow: RunJson;
  /** Workspace variables, read-only inside a run. */
  vars?: RunJson;
};

const scopeStore = new AsyncLocalStorage<ExpressionScope>();

export function withExpressionScope<T>(scope: ExpressionScope, fn: () => Promise<T>): Promise<T> {
  return scopeStore.run(scope, fn);
}

function currentScope(): ExpressionScope | undefined {
  return scopeStore.getStore();
}

export function splitPath(path: string): string[] {
  const parts: string[] = [];
  let buf = '';
  let i = 0;
  while (i < path.length) {
    const ch = path[i]!;
    if (ch === '.') {
      if (buf) parts.push(buf);
      buf = '';
      i++;
      continue;
    }
    if (ch === '[') {
      if (buf) parts.push(buf);
      buf = '';
      const close = path.indexOf(']', i);
      if (close === -1) {
        buf = path.slice(i);
        break;
      }
      parts.push(unquote(path.slice(i + 1, close).trim()));
      i = close + 1;
      continue;
    }
    buf += ch;
    i++;
  }
  if (buf) parts.push(buf);
  return parts;
}

export function getPath(root: unknown, parts: string[]): unknown {
  let cur: unknown = root;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (p === 'length' && (Array.isArray(cur) || typeof cur === 'string')) {
      cur = cur.length;
      continue;
    }
    if (Array.isArray(cur)) {
      const idx = Number(p);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx < 0 ? cur.length + idx : idx];
      continue;
    }
    if (typeof cur !== 'object') return undefined;
    cur = (cur as RunJson)[p];
  }
  return cur;
}

/** Resolves `a.b[0].c` (optionally prefixed with `$json.`); literal keys containing dots win. */
export function resolvePath(json: RunJson, path: string): unknown {
  if (!path) return undefined;
  const clean = path.startsWith('$json.') ? path.slice(6) : path;
  if (Object.prototype.hasOwnProperty.call(json, clean)) return json[clean];
  return getPath(json, splitPath(clean));
}

function unquote(s: string): string {
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

/** Splits on `sep` outside of quotes and brackets. */
function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = [];
  let buf = '';
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      buf += ch;
      if (ch === quote && input[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '[' || ch === '(') depth++;
    if (ch === ']' || ch === ')') depth--;
    if (depth === 0 && input.startsWith(sep, i)) {
      if (sep === '|' && (input[i + 1] === '|' || input[i - 1] === '|')) {
        buf += ch;
        continue;
      }
      out.push(buf);
      buf = '';
      i += sep.length - 1;
      continue;
    }
    buf += ch;
  }
  out.push(buf);
  return out;
}

function startOfTodayIso(): string {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString().slice(0, 10);
}

function resolveVariable(token: string, json: RunJson): unknown {
  const scope = currentScope();
  if (token === '$json') return json;
  if (token.startsWith('$json')) return getPath(json, splitPath(token.slice(5)));
  if (token === '$now') return new Date().toISOString();
  if (token === '$today') return startOfTodayIso();
  if (token.startsWith('$trigger')) return getPath(scope?.trigger ?? {}, splitPath(token.slice(8)));
  if (token.startsWith('$execution')) return getPath(scope?.execution ?? {}, splitPath(token.slice(10)));
  if (token.startsWith('$workflow')) return getPath(scope?.workflow ?? {}, splitPath(token.slice(9)));
  if (token.startsWith('$vars')) return getPath(scope?.vars ?? {}, splitPath(token.slice(5)));
  if (token.startsWith('$node')) {
    const parts = splitPath(token.slice(5));
    const [ref, ...rest] = parts;
    if (!ref) return undefined;
    const nodes = scope?.nodes ?? {};
    const out = nodes[ref] ?? nodes[ref.toLowerCase()];
    const path = rest[0] === 'json' ? rest.slice(1) : rest;
    return getPath(out, path);
  }
  return resolvePath(json, token);
}

function evaluateOperand(raw: string, json: RunJson): unknown {
  const alternatives = splitTopLevel(raw, '||').map((s) => s.trim());
  if (alternatives.length > 1) {
    let last: unknown;
    for (const alt of alternatives) {
      last = evaluateOperand(alt, json);
      if (last !== undefined && last !== null && last !== '' && last !== false) return last;
    }
    return last;
  }
  const token = raw.trim();
  if (!token) return undefined;
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    return unquote(token);
  }
  if (/^-?\d+(\.\d+)?$/.test(token)) return Number(token);
  if (token === 'true') return true;
  if (token === 'false') return false;
  if (token === 'null') return null;
  return resolveVariable(token, json);
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === 'number') return new Date(value);
  if (typeof value === 'string' && value.trim()) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

export function formatDate(value: unknown, pattern = 'YYYY-MM-DD'): string {
  const d = toDate(value);
  if (!d) return '';
  if (pattern === 'iso') return d.toISOString();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return pattern.replace(/YYYY|MMM|MM|DD|HH|mm|ss/g, (tok) => {
    switch (tok) {
      case 'YYYY':
        return String(d.getUTCFullYear());
      case 'MMM':
        return months[d.getUTCMonth()]!;
      case 'MM':
        return pad(d.getUTCMonth() + 1);
      case 'DD':
        return pad(d.getUTCDate());
      case 'HH':
        return pad(d.getUTCHours());
      case 'mm':
        return pad(d.getUTCMinutes());
      default:
        return pad(d.getUTCSeconds());
    }
  });
}

function toText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function toArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === '') return [];
  return [value];
}

export const EXPRESSION_FILTERS = [
  'upper',
  'lower',
  'trim',
  'capitalize',
  'title',
  'slug',
  'truncate',
  'replace',
  'split',
  'join',
  'first',
  'last',
  'length',
  'default',
  'number',
  'round',
  'abs',
  'json',
  'string',
  'date',
  'addDays',
  'addHours',
  'urlencode',
  'keys',
  'values',
  'sum',
  'unique',
] as const;

function applyFilter(value: unknown, spec: string, json: RunJson): unknown {
  const [nameRaw, ...argRaw] = splitTopLevel(spec, ':');
  const name = (nameRaw ?? '').trim();
  const args = argRaw.map((a) => evaluateOperand(a, json));
  const text = () => toText(value);
  switch (name) {
    case 'upper':
      return text().toUpperCase();
    case 'lower':
      return text().toLowerCase();
    case 'trim':
      return text().trim();
    case 'capitalize': {
      const t = text();
      return t.charAt(0).toUpperCase() + t.slice(1);
    }
    case 'title':
      return text()
        .toLowerCase()
        .replace(/\b\w/g, (c) => c.toUpperCase());
    case 'slug':
      return text()
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    case 'truncate': {
      const n = Number(args[0] ?? 50);
      const t = text();
      return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t;
    }
    case 'replace':
      return text().split(toText(args[0])).join(toText(args[1]));
    case 'split':
      return text().split(toText(args[0] ?? ','));
    case 'map': {
      const field = splitPath(toText(args[0] ?? ''));
      return toArray(value).map((item) => (field.length ? getPath(item, field) : item));
    }
    case 'join':
      return toArray(value).map(toText).join(args[0] === undefined ? ', ' : toText(args[0]));
    case 'first':
      return Array.isArray(value) ? value[0] : text().charAt(0);
    case 'last':
      return Array.isArray(value) ? value[value.length - 1] : text().slice(-1);
    case 'length':
      if (Array.isArray(value)) return value.length;
      if (value && typeof value === 'object') return Object.keys(value).length;
      return text().length;
    case 'default':
      return value === undefined || value === null || value === '' ? args[0] : value;
    case 'number': {
      const n = Number(typeof value === 'string' ? value.replace(/[^0-9.eE+-]/g, '') : value);
      return Number.isFinite(n) ? n : 0;
    }
    case 'round': {
      const digits = Number(args[0] ?? 0);
      const f = 10 ** digits;
      return Math.round(Number(value) * f) / f;
    }
    case 'abs':
      return Math.abs(Number(value));
    case 'json':
      return JSON.stringify(value);
    case 'string':
      return text();
    case 'date':
      return formatDate(value, args[0] === undefined ? 'YYYY-MM-DD' : toText(args[0]));
    case 'addDays':
    case 'addHours': {
      const d = toDate(value) ?? new Date();
      const amount = Number(args[0] ?? 0) * (name === 'addDays' ? 86_400_000 : 3_600_000);
      return new Date(d.getTime() + amount).toISOString();
    }
    case 'urlencode':
      return encodeURIComponent(text());
    case 'keys':
      return value && typeof value === 'object' ? Object.keys(value) : [];
    case 'values':
      return value && typeof value === 'object' ? Object.values(value) : [];
    case 'sum':
      return toArray(value).reduce<number>((acc, v) => acc + (Number(v) || 0), 0);
    case 'unique':
      return [...new Set(toArray(value).map((v) => (typeof v === 'object' ? JSON.stringify(v) : v)))];
    default:
      throw new Error(`Unknown expression filter "${name}"`);
  }
}

/** Evaluates the inside of a `{{ }}` block, e.g. `$json.name | upper | default:'n/a'`. */
export function evaluateExpression(expr: string, json: RunJson): unknown {
  const [head, ...filters] = splitTopLevel(expr, '|');
  let value = evaluateOperand(head ?? '', json);
  for (const f of filters) {
    if (f.trim()) value = applyFilter(value, f.trim(), json);
  }
  return value;
}

const BLOCK = /\{\{([\s\S]+?)\}\}/g;
const SINGLE_BLOCK = /^\s*\{\{([\s\S]+?)\}\}\s*$/;

export function renderTemplate(template: string, json: RunJson): string {
  return template.replace(BLOCK, (_m, expr: string) => toText(evaluateExpression(expr, json)));
}

/** Like renderTemplate, but a value that is exactly one `{{ }}` keeps its type (number, object, ...). */
export function renderValue(raw: unknown, json: RunJson): unknown {
  if (typeof raw === 'string') {
    const single = SINGLE_BLOCK.exec(raw);
    if (single && !single[1]!.includes('}}')) return evaluateExpression(single[1]!, json);
    if (raw.includes('{{')) return renderTemplate(raw, json);
    if (raw.startsWith('$json.')) return resolvePath(json, raw);
    return raw;
  }
  if (Array.isArray(raw)) return raw.map((v) => renderValue(v, json));
  if (raw && typeof raw === 'object') {
    const out: RunJson = {};
    for (const [k, v] of Object.entries(raw as RunJson)) out[k] = renderValue(v, json);
    return out;
  }
  return raw;
}

export const CONDITION_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'gt',
  'gte',
  'lt',
  'lte',
  'before',
  'after',
  'in',
  'not_in',
  'regex',
  'exists',
  'not_exists',
  'is_empty',
  'is_not_empty',
  'is_true',
  'is_false',
] as const;

function isEmpty(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim().length === 0;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

function asList(expected: unknown): string[] {
  if (Array.isArray(expected)) return expected.map(toText);
  return toText(expected)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function numericPair(a: unknown, b: unknown): [number, number] | null {
  const x = typeof a === 'number' ? a : Number(a);
  const y = typeof b === 'number' ? b : Number(b);
  if (a === '' || b === '' || a === null || b === null || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  return [x, y];
}

function comparable(a: unknown, b: unknown): [number, number] | null {
  const nums = numericPair(a, b);
  if (nums) return nums;
  const da = toDate(a);
  const db = toDate(b);
  if (da && db) return [da.getTime(), db.getTime()];
  return null;
}

function truthy(v: unknown): boolean {
  if (typeof v === 'string') return ['true', 'yes', '1', 'y', 'on'].includes(v.trim().toLowerCase());
  return Boolean(v);
}

export function evaluateCondition(actual: unknown, op: string, expected: unknown): boolean {
  switch (op) {
    case 'equals': {
      const nums = numericPair(actual, expected);
      if (nums && typeof actual !== 'boolean') return nums[0] === nums[1];
      return toText(actual) === toText(expected);
    }
    case 'not_equals':
      return !evaluateCondition(actual, 'equals', expected);
    case 'contains':
      if (Array.isArray(actual)) return actual.some((v) => toText(v) === toText(expected));
      return toText(actual).toLowerCase().includes(toText(expected).toLowerCase());
    case 'not_contains':
      return !evaluateCondition(actual, 'contains', expected);
    case 'starts_with':
      return toText(actual).toLowerCase().startsWith(toText(expected).toLowerCase());
    case 'ends_with':
      return toText(actual).toLowerCase().endsWith(toText(expected).toLowerCase());
    case 'gt':
    case 'after': {
      const c = comparable(actual, expected);
      return c !== null && c[0] > c[1];
    }
    case 'gte': {
      const c = comparable(actual, expected);
      return c !== null && c[0] >= c[1];
    }
    case 'lt':
    case 'before': {
      const c = comparable(actual, expected);
      return c !== null && c[0] < c[1];
    }
    case 'lte': {
      const c = comparable(actual, expected);
      return c !== null && c[0] <= c[1];
    }
    case 'in':
      return asList(expected).includes(toText(actual));
    case 'not_in':
      return !asList(expected).includes(toText(actual));
    case 'regex':
      try {
        return new RegExp(toText(expected), 'i').test(toText(actual));
      } catch {
        return false;
      }
    case 'exists':
      return actual !== undefined && actual !== null && toText(actual).length > 0;
    case 'not_exists':
      return actual === undefined || actual === null || toText(actual).length === 0;
    case 'is_empty':
      return isEmpty(actual);
    case 'is_not_empty':
      return !isEmpty(actual);
    case 'is_true':
      return truthy(actual);
    case 'is_false':
      return !truthy(actual);
    default:
      return Boolean(actual);
  }
}
