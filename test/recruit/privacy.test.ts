import { describe, expect, it } from 'vitest';

import { WEBHOOK_EVENTS, webhookEventFor } from '../../src/recruit/domain/webhook-events.js';
import { assessHealth } from '../../src/recruit/system.service.js';
import { ERASURE_STEPS } from '../../src/recruit/privacy/candidate-eraser.js';
import {
  CANDIDATE_DATA_MAP,
  CANDIDATE_TABLES,
  erasedEmail,
  EVENT_FREE_TEXT_KEYS,
  NON_PERSONAL_TABLES,
  requestDueAt,
  retentionCutoff,
} from '../../src/recruit/privacy/data-map.js';

describe('candidate data map', () => {
  it('has exactly one erasure step slot per mapped table', () => {
    expect(Object.keys(ERASURE_STEPS).sort()).toEqual([...CANDIDATE_TABLES].sort());
  });

  it('implements a step for every workspace table that is not retained', () => {
    for (const table of CANDIDATE_TABLES) {
      const entry = CANDIDATE_DATA_MAP[table];
      const step = ERASURE_STEPS[table];
      if (entry.scope === 'workspace' && entry.treatment !== 'retain') expect(step, table).toBeTypeOf('function');
      if (entry.scope === 'account') expect(step, table).toBeNull();
    }
  });

  it('runs steps in foreign-key order', () => {
    const order = Object.keys(ERASURE_STEPS);
    expect(order.indexOf('ats_applications')).toBeLessThan(order.indexOf('ats_resumes'));
    expect(order.indexOf('ats_resumes')).toBeLessThan(order.indexOf('ats_candidates'));
  });

  it('never lists a table as both personal and non-personal', () => {
    for (const table of Object.keys(NON_PERSONAL_TABLES)) expect(CANDIDATE_TABLES).not.toContain(table);
  });

  it('documents a reason for every table', () => {
    for (const table of CANDIDATE_TABLES) expect(CANDIDATE_DATA_MAP[table].reason.length, table).toBeGreaterThan(10);
  });

  it('strips free-text keys that can quote the candidate', () => {
    expect(EVENT_FREE_TEXT_KEYS).toEqual(expect.arrayContaining(['note', 'reason', 'comment', 'subject', 'fileName']));
  });
});

describe('privacy dates', () => {
  const now = new Date('2026-03-31T10:00:00Z');

  it('computes the retention cutoff in calendar months', () => {
    expect(retentionCutoff(12, now).toISOString()).toBe('2025-03-31T10:00:00.000Z');
    expect(retentionCutoff(3, new Date('2026-05-15T00:00:00Z')).toISOString()).toBe('2026-02-15T00:00:00.000Z');
  });

  it('computes the statutory request deadline', () => {
    expect(requestDueAt(30, now).toISOString()).toBe('2026-04-30T10:00:00.000Z');
  });

  it('uses an undeliverable placeholder address', () => {
    expect(erasedEmail('abc')).toBe('erased+abc@invalid');
  });
});

describe('downstream erasure propagation', () => {
  it('publishes candidate.erased as an identifier-only webhook', () => {
    expect(webhookEventFor('erased')).toBe('candidate.erased');
    expect(WEBHOOK_EVENTS['candidate.erased'].fields).toEqual([]);
  });
});

describe('privacy health', () => {
  const base = { jobs: [], mail: { pending: 0, failed24h: 0, sent24h: 0, oldestDueAt: null }, runnerOnline: true, now: Date.now() } as unknown as Parameters<typeof assessHealth>[0];

  it('is healthy with no privacy work outstanding', () => {
    expect(assessHealth({ ...base, privacy: { pending: 2, dueSoon: 0, overdue: 0, purgeBacklog: 4, purgeFailing: 0 } }).status).toBe('ok');
  });

  it('warns before automatic fulfilment and when the job is stuck', () => {
    const { status, issues } = assessHealth({ ...base, privacy: { pending: 3, dueSoon: 1, overdue: 2, purgeBacklog: 0, purgeFailing: 1 } });
    expect(status).toBe('degraded');
    expect(issues.join(' ')).toMatch(/past their deadline.*due within 7 days.*could not be deleted/s);
  });
});
