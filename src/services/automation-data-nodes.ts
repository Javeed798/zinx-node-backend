/** CSV, HTML extract and evaluation matching helpers for Automations. */

export function parseCsv(text: string, delimiter = ','): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.length > 0)) rows.push(row);
  if (rows.length === 0) return [];
  const headers = rows[0]!.map((h, i) => h.trim() || `col${i + 1}`);
  return rows.slice(1).map((cols) => {
    const item: Record<string, string> = {};
    headers.forEach((h, i) => {
      item[h] = cols[i] ?? '';
    });
    return item;
  });
}

function csvEscape(value: unknown, delimiter: string): string {
  const text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (text.includes('"') || text.includes(delimiter) || text.includes('\n') || text.includes('\r')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function stringifyCsv(input: unknown, delimiter = ','): string {
  const rows = Array.isArray(input) ? input : [input];
  const objects = rows.map((row) =>
    row && typeof row === 'object' && !Array.isArray(row) ? (row as Record<string, unknown>) : { value: row },
  );
  const headers = [...new Set(objects.flatMap((row) => Object.keys(row)))];
  if (headers.length === 0) return '';
  const lines = [headers.map((h) => csvEscape(h, delimiter)).join(delimiter)];
  for (const row of objects) {
    lines.push(headers.map((h) => csvEscape((row as Record<string, unknown>)[h], delimiter)).join(delimiter));
  }
  return lines.join('\n');
}

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractHtml(
  html: string,
  selector: string,
): { text: string; matches: string[]; links: string[]; emails: string[] } {
  const text = stripTags(html);
  const links = [...html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]!);
  const emails = [...text.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map((m) => m[0]!);
  const sel = selector.trim();
  const matches: string[] = [];
  if (!sel) {
    return { text, matches: text ? [text] : [], links, emails };
  }
  if (sel.startsWith('#')) {
    const id = sel.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<([a-z0-9]+)([^>]*\\sid=["']${id}["'][^>]*)>([\\s\\S]*?)</\\1>`, 'gi');
    for (const m of html.matchAll(re)) matches.push(stripTags(m[3] ?? ''));
  } else if (sel.startsWith('.')) {
    const cls = sel.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<([a-z0-9]+)([^>]*\\sclass=["'][^"']*\\b${cls}\\b[^"']*["'][^>]*)>([\\s\\S]*?)</\\1>`, 'gi');
    for (const m of html.matchAll(re)) matches.push(stripTags(m[3] ?? ''));
  } else {
    const tag = sel.replace(/[^a-z0-9-]/gi, '');
    if (tag) {
      const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
      for (const m of html.matchAll(re)) matches.push(stripTags(m[1] ?? ''));
    }
  }
  return { text, matches, links, emails };
}

export function expectedSubsetMatch(actual: unknown, expected: unknown): boolean {
  if (expected === null || expected === undefined) return actual === expected;
  if (typeof expected !== 'object') return actual === expected;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length < expected.length) return false;
    return expected.every((item, i) => expectedSubsetMatch(actual[i], item));
  }
  if (!actual || typeof actual !== 'object') return false;
  return Object.entries(expected as Record<string, unknown>).every(([key, value]) =>
    expectedSubsetMatch((actual as Record<string, unknown>)[key], value),
  );
}
