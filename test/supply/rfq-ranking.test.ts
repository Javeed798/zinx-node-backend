import { describe, expect, it } from 'vitest';
import { rankQuotations } from '../../src/supply/services/procurement.service.js';

const lines = [{ id: 'L1' }, { id: 'L2' }, { id: 'L3' }];
const quote = (id: string, total: number, extra: Partial<Parameters<typeof rankQuotations>[1][number]> = {}) => ({
  id,
  vendorId: `v-${id}`,
  vendorName: `Vendor ${id}`,
  status: 'submitted',
  total,
  deliveryDays: 10,
  warrantyMonths: 12,
  paymentTermsDays: 30,
  lines: [],
  ...extra,
});

describe('rankQuotations', () => {
  it('returns empty results without quotes', () => {
    expect(rankQuotations(lines, [], { price: 100 }, new Map())).toEqual({ ranking: [], cheapestByLine: {} });
  });

  it('ranks by weighted score and breaks ties on price', () => {
    const { ranking } = rankQuotations(lines, [quote('a', 1200), quote('b', 1000), quote('c', 1000)], { price: 100 }, new Map());
    expect(ranking.map((r) => r.quotationId)).toEqual(['b', 'c', 'a']);
    expect(ranking[0]!.score).toBe(100);
    expect(ranking[2]!.score).toBeCloseTo(83.3, 1);
  });

  it('lets non-price criteria outweigh a cheaper quote', () => {
    const { ranking } = rankQuotations(
      lines,
      [quote('cheap', 1000, { deliveryDays: 60 }), quote('fast', 1100, { deliveryDays: 5 })],
      { price: 30, delivery: 70 },
      new Map(),
    );
    expect(ranking[0]!.quotationId).toBe('fast');
  });

  it('uses vendor quality scores and defaults unknown vendors to 70', () => {
    const { ranking } = rankQuotations(lines, [quote('a', 1000), quote('b', 1000)], { quality: 100 }, new Map([['v-b', 95]]));
    expect(ranking.map((r) => [r.quotationId, r.parts.quality])).toEqual([['b', 95], ['a', 70]]);
  });

  it('picks the cheapest quotation per line and skips unquoted lines', () => {
    const { cheapestByLine } = rankQuotations(
      lines,
      [
        quote('a', 0, { lines: [{ rfqLineId: 'L1', unitPrice: 5 }, { rfqLineId: 'L2', unitPrice: 9 }] }),
        quote('b', 0, { lines: [{ rfqLineId: 'L1', unitPrice: 6 }, { rfqLineId: 'L2', unitPrice: 4 }] }),
      ],
      { price: 100 },
      new Map(),
    );
    expect(cheapestByLine).toEqual({ L1: 'a', L2: 'b' });
  });
});
