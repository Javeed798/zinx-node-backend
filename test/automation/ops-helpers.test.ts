import { describe, expect, it } from 'vitest';

import { extractHtml, expectedSubsetMatch, parseCsv, stringifyCsv } from '../../src/services/automation-data-nodes.js';
import { redactValue } from '../../src/services/automation-redact.js';

describe('automation redaction', () => {
  it('masks configured keys at every depth', () => {
    expect(
      redactValue({ email: 'ada@example.com', password: 'secret', nested: { token: 'abc', ok: true } }, ['password', 'token']),
    ).toEqual({ email: 'ada@example.com', password: '••••••••', nested: { token: '••••••••', ok: true } });
  });
});

describe('automation data nodes', () => {
  it('parses and writes CSV', () => {
    const rows = parseCsv('name,email\nAda,"ada@example.com"\n');
    expect(rows).toEqual([{ name: 'Ada', email: 'ada@example.com' }]);
    expect(stringifyCsv(rows)).toContain('Ada');
  });

  it('extracts HTML text, links and selectors', () => {
    const html = '<html><body><h1 id="title">Hello</h1><a href="https://holqen.test">Go</a> ada@example.com</body></html>';
    const extracted = extractHtml(html, '#title');
    expect(extracted.matches[0]).toBe('Hello');
    expect(extracted.links).toContain('https://holqen.test');
    expect(extracted.emails).toContain('ada@example.com');
  });

  it('matches expected evaluation subsets', () => {
    expect(expectedSubsetMatch({ email: 'ada@example.com', extra: 1 }, { email: 'ada@example.com' })).toBe(true);
    expect(expectedSubsetMatch({ email: 'other' }, { email: 'ada@example.com' })).toBe(false);
  });
});
