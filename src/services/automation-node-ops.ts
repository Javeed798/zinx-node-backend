import { createHash, randomUUID } from 'node:crypto';

export type RunJson = Record<string, unknown>;

export function interpolateString(json: RunJson, template: string): string {
  return template.replace(/\{\{\s*\$json\.([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) =>
    String(json[key] ?? ''),
  );
}

export function resolveJsonPath(json: RunJson, path: string): unknown {
  if (!path) return undefined;
  const clean = path.startsWith('$json.') ? path.slice(6) : path;
  const parts = clean.split('.');
  let cur: unknown = json;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

export function applyTemplateValue(json: RunJson, raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  if (raw.includes('{{')) return interpolateString(json, raw);
  if (raw.startsWith('$json.')) return resolveJsonPath(json, raw);
  return raw;
}

export function hashText(algorithm: 'sha256' | 'sha512', text: string): string {
  return createHash(algorithm).update(text, 'utf8').digest('hex');
}

export function base64Transform(mode: 'encode' | 'decode', input: string): string {
  if (mode === 'encode') return Buffer.from(input, 'utf8').toString('base64');
  return Buffer.from(input, 'base64').toString('utf8');
}

export function pickKeys(json: RunJson, keys: string[]): RunJson {
  const out: RunJson = {};
  for (const k of keys) {
    if (k in json) out[k] = json[k];
  }
  return out;
}

export function omitKeys(json: RunJson, keys: string[]): RunJson {
  const drop = new Set(keys);
  const out: RunJson = { ...json };
  for (const k of drop) delete out[k];
  return out;
}

export function parseJsonText(text: string): unknown {
  return JSON.parse(text) as unknown;
}

export function newUuid(): string {
  return randomUUID();
}

/** Merge query object onto URL; values support {{ $json.key }} templates. */
export function applyQueryParams(baseUrl: string, query: unknown, json: RunJson): string {
  if (!query || typeof query !== 'object' || Array.isArray(query)) return baseUrl;
  const u = new URL(baseUrl);
  for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
    if (!k) continue;
    const resolved = applyTemplateValue(json, v);
    u.searchParams.set(k, String(resolved ?? ''));
  }
  return u.toString();
}

export function resolveHeaderMap(raw: unknown, json: RunJson): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k) continue;
    const s = String(applyTemplateValue(json, v) ?? '');
    out[k] = s.includes('{{') ? interpolateString(json, s) : s;
  }
  return out;
}

function evalItemCondition(actual: unknown, op: string, expected: unknown): boolean {
  switch (op) {
    case 'equals':
      return String(actual ?? '') === String(expected ?? '');
    case 'not_equals':
      return String(actual ?? '') !== String(expected ?? '');
    case 'contains':
      return String(actual ?? '').includes(String(expected ?? ''));
    case 'gt':
      return Number(actual ?? 0) > Number(expected ?? 0);
    case 'lt':
      return Number(actual ?? 0) < Number(expected ?? 0);
    case 'exists':
      return actual !== undefined && actual !== null && String(actual).length > 0;
    default:
      return Boolean(actual);
  }
}

export function filterItems(items: unknown[], field: string, operator: string, value: unknown): unknown[] {
  return items.filter((item) => {
    const rec = item && typeof item === 'object' ? (item as RunJson) : { value: item };
    const actual = resolveJsonPath(rec, field);
    return evalItemCondition(actual, operator, value);
  });
}

export function limitItems(items: unknown[], maxItems: number): unknown[] {
  const limit = Math.max(1, Math.min(Number(maxItems) || 10, 5000));
  return items.slice(0, limit);
}

export function removeDuplicateItems(items: unknown[], field: string): unknown[] {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const item of items) {
    const rec = item && typeof item === 'object' ? (item as RunJson) : { value: item };
    const val = field ? resolveJsonPath(rec, field) : item;
    const key = typeof val === 'object' ? JSON.stringify(val) : String(val ?? '');
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

export function splitOutField(json: RunJson, field: string): unknown[] {
  const raw = resolveJsonPath(json, field);
  if (Array.isArray(raw)) return raw;
  if (raw !== undefined && raw !== null) return [raw];
  return [];
}

export function aggregateField(items: unknown[], field: string, outputKey: string): RunJson {
  const values = items.map((item) => {
    if (item && typeof item === 'object' && field) {
      return resolveJsonPath(item as RunJson, field);
    }
    return item;
  });
  return { [outputKey || 'aggregated']: values, count: values.length };
}

export function summarizeItems(
  items: unknown[],
  field: string,
  operation: 'count' | 'sum' | 'avg' | 'min' | 'max',
  outputKey: string,
): RunJson {
  const key = outputKey || operation;
  if (operation === 'count') {
    return { [key]: items.length };
  }
  const nums = items
    .map((item) => {
      const v = item && typeof item === 'object' && field ? resolveJsonPath(item as RunJson, field) : item;
      return Number(v);
    })
    .filter((n) => !Number.isNaN(n));
  if (nums.length === 0) return { [key]: 0 };
  if (operation === 'sum') return { [key]: nums.reduce((a, b) => a + b, 0) };
  if (operation === 'avg') return { [key]: nums.reduce((a, b) => a + b, 0) / nums.length };
  if (operation === 'min') return { [key]: Math.min(...nums) };
  if (operation === 'max') return { [key]: Math.max(...nums) };
  return { [key]: items.length };
}

export function renameKeysMap(json: RunJson, mapping: Record<string, string>): RunJson {
  const out: RunJson = { ...json };
  for (const [fromKey, toKey] of Object.entries(mapping)) {
    const cleanFrom = fromKey.trim();
    const cleanTo = toKey.trim();
    if (!cleanFrom || !cleanTo || cleanFrom === cleanTo) continue;
    if (cleanFrom in out) {
      out[cleanTo] = out[cleanFrom];
      delete out[cleanFrom];
    }
  }
  return out;
}

export function sortItemsByField(items: unknown[], field: string, direction: 'asc' | 'desc'): unknown[] {
  const mult = direction === 'desc' ? -1 : 1;
  return [...items].sort((a, b) => {
    const va = a && typeof a === 'object' && field ? resolveJsonPath(a as RunJson, field) : a;
    const vb = b && typeof b === 'object' && field ? resolveJsonPath(b as RunJson, field) : b;
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * mult;
    return String(va ?? '').localeCompare(String(vb ?? '')) * mult;
  });
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function xmlTagName(key: string): string {
  const clean = key.replace(/[^a-zA-Z0-9_.-]/g, '_');
  return /^[a-zA-Z_]/.test(clean) ? clean : `_${clean}`;
}

export function jsonToXml(value: unknown, rootName = 'root'): string {
  const render = (name: string, v: unknown): string => {
    const tag = xmlTagName(name);
    if (Array.isArray(v)) return v.map((item) => render(name, item)).join('');
    if (v !== null && typeof v === 'object') {
      const inner = Object.entries(v as RunJson)
        .map(([k, child]) => render(k, child))
        .join('');
      return `<${tag}>${inner}</${tag}>`;
    }
    if (v === null || v === undefined) return `<${tag}/>`;
    return `<${tag}>${escapeXml(String(v))}</${tag}>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>${render(rootName, value)}`;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Element/text XML parser (attributes ignored). Repeated sibling tags become arrays. */
export function xmlToJson(xml: string): unknown {
  const src = xml
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, c: string) => escapeXml(c))
    .trim();
  let pos = 0;

  const parseNode = (): { name: string; value: unknown } => {
    const open = /^<([a-zA-Z_][\w.:-]*)([^>]*?)(\/?)>/.exec(src.slice(pos));
    if (!open) throw new Error(`Invalid XML near position ${pos}`);
    const name = open[1] ?? '';
    pos += open[0].length;
    if (open[3] === '/') return { name, value: null };

    const children: RunJson = {};
    let text = '';
    let hasChildren = false;
    for (;;) {
      if (pos >= src.length) throw new Error(`Unclosed tag <${name}>`);
      if (src.startsWith(`</${name}`, pos)) {
        pos = src.indexOf('>', pos) + 1;
        break;
      }
      if (src[pos] === '<') {
        hasChildren = true;
        const child = parseNode();
        const existing = children[child.name];
        if (existing === undefined) children[child.name] = child.value;
        else if (Array.isArray(existing)) existing.push(child.value);
        else children[child.name] = [existing, child.value];
      } else {
        const next = src.indexOf('<', pos);
        text += src.slice(pos, next === -1 ? src.length : next);
        pos = next === -1 ? src.length : next;
      }
    }
    if (hasChildren) return { name, value: children };
    const trimmed = unescapeXml(text.trim());
    return { name, value: trimmed };
  };

  if (!src) return {};
  const root = parseNode();
  return { [root.name]: root.value };
}

export function markdownTransform(mode: 'mdToHtml' | 'htmlToText', input: string): string {
  if (mode === 'htmlToText') {
    return input
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return input
    .replace(/^### (.*$)/gim, '<h3>$1</h3>')
    .replace(/^## (.*$)/gim, '<h2>$1</h2>')
    .replace(/^# (.*$)/gim, '<h1>$1</h1>')
    .replace(/\*\*(.*?)\*\*/gim, '<strong>$1</strong>')
    .replace(/\*(.*?)\*/gim, '<em>$1</em>')
    .replace(/\n/gim, '<br />');
}

