import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { vendorScorecard } from '../../src/supply/services/vendor.service.js';
import { createHarness, type Harness } from './harness.js';

const none = { orders: 0, onTime: null, fulfillment: null, quality: null, returns: null, response: null, compliance: null, priceIndex: null };

describe('vendorScorecard', () => {
  it('is null without any metric', () => {
    expect(vendorScorecard(none)).toBeNull();
  });

  it('renormalises over the metrics that exist', () => {
    expect(vendorScorecard({ ...none, compliance: 80 })).toBeCloseTo(80);
    expect(vendorScorecard({ ...none, onTime: 100, quality: 60 })).toBeCloseTo((100 * 0.3 + 60 * 0.25) / 0.55);
  });

  it('penalises returns and slow responses with floors at zero', () => {
    expect(vendorScorecard({ ...none, returns: 50 })).toBe(0);
    expect(vendorScorecard({ ...none, response: 10 })).toBeCloseTo(80);
    expect(vendorScorecard({ ...none, response: 500 })).toBe(0);
  });
});

describe('vendor score job (set-based)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  }, 60_000);
  afterAll(async () => {
    await h?.close();
  }, 60_000);

  it('scores every active vendor in one run and is idempotent for the period', async () => {
    const { admin } = h.tenant;
    const create = async (name: string, email: string) => {
      const v = await h.api<{ id: string }>(admin, 'POST', h.ws(h.tenant, '/vendors'), { name, email, taxId: `T-${name}`, bankDetails: { accountNumber: '1', bankName: 'B' } });
      expect(v.status).toBe(201);
      await h.api(admin, 'POST', h.ws(h.tenant, `/vendors/${v.body.id}/submit`));
      await h.approveAll(h.tenant, v.body.id);
      return v.body.id;
    };
    const a = await create('Score A', 'a@score.test');
    const b = await create('Score B', 'b@score.test');
    await h.admin.query(
      `INSERT INTO scm_vendor_documents (id, workspace_id, vendor_id, doc_type, title, status)
       SELECT gen_random_uuid(), $1, $2, 'other', t, s FROM (VALUES ('one','verified'),('two','submitted')) AS x(t, s)`,
      [h.tenant.workspaceId, a],
    );

    for (let run = 0; run < 2; run++) {
      const res = await h.api(admin, 'POST', h.ws(h.tenant, '/automation/rules/vendor_scores/run'));
      expect(res.status).toBe(200);
    }
    const rows = await h.admin.query<{ vendorId: string; n: number }>(
      `SELECT vendor_id AS "vendorId", count(*)::int AS n FROM scm_vendor_scores WHERE vendor_id = ANY($1::uuid[]) GROUP BY vendor_id`,
      [[a, b]],
    );
    expect(rows.rows.find((r) => r.vendorId === a)?.n).toBe(1);
    for (const r of rows.rows) expect(r.n).toBe(1);
    const vendor = await h.admin.query<{ score: number }>(`SELECT score::float AS score FROM scm_vendors WHERE id = $1`, [a]);
    expect(vendor.rows[0]!.score).toBeCloseTo(50);
  });
});
