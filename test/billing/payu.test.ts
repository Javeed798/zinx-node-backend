import { describe, expect, it } from 'vitest';

import { invoiceTotal } from '../../src/billing/catalog.js';
import { requestHash, reverseHash, verifyReverseHash } from '../../src/billing/payu.js';

describe('PayU hashes', () => {
  it('builds a stable request hash', () => {
    const hash = requestHash({
      key: 'merchant',
      txnid: 'HLQ123',
      amount: '2004.82',
      productinfo: 'Holqen Starter monthly',
      firstname: 'Ada',
      email: 'ada@example.com',
      udf1: 'org',
      salt: 'salt',
    });
    expect(hash).toHaveLength(128);
    expect(
      requestHash({
        key: 'merchant',
        txnid: 'HLQ123',
        amount: '2004.82',
        productinfo: 'Holqen Starter monthly',
        firstname: 'Ada',
        email: 'ada@example.com',
        udf1: 'org',
        salt: 'salt',
      }),
    ).toBe(hash);
  });

  it('accepts a matching reverse hash and rejects a tampered one', () => {
    const payload = {
      status: 'success',
      email: 'ada@example.com',
      firstname: 'Ada',
      productinfo: 'Holqen Starter monthly',
      amount: '2004.82',
      txnid: 'HLQ123',
      key: 'merchant',
      udf1: 'org',
    };
    const hash = reverseHash(payload, 'salt');
    expect(verifyReverseHash({ ...payload, hash }, 'salt')).toBe(true);
    expect(verifyReverseHash({ ...payload, hash, amount: '1.00' }, 'salt')).toBe(false);
  });
});

describe('GST', () => {
  it('adds 18 percent on top of the catalog price', () => {
    expect(invoiceTotal(1699, 18)).toEqual({ subtotal: 1699, gst: 305.82, total: 2004.82 });
  });
});
