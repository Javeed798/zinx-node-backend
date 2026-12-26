import { describe, expect, it } from 'vitest';

import { ConflictError } from '../../src/errors/conflict-error.js';
import {
  allowedOfferActions,
  assertOffer,
  canOffer,
  currentApprovalStep,
  isOfferExpired,
  OFFER_STATUSES,
  OPEN_OFFER_STATUSES,
  statusAfterDecisions,
  TERMINAL_OFFER_STATUSES,
} from '../../src/recruit/domain/offer-lifecycle.js';

describe('offer lifecycle', () => {
  it('partitions every status into open or terminal', () => {
    const all = new Set([...OPEN_OFFER_STATUSES, ...TERMINAL_OFFER_STATUSES]);
    expect([...all].sort()).toEqual([...OFFER_STATUSES].sort());
    expect(OPEN_OFFER_STATUSES.filter((s) => TERMINAL_OFFER_STATUSES.includes(s))).toEqual([]);
  });

  it('allows no lifecycle action from a terminal status except hiring an accepted offer', () => {
    for (const status of TERMINAL_OFFER_STATUSES) {
      expect(allowedOfferActions(status)).toEqual(status === 'accepted' ? ['hire'] : []);
    }
  });

  it('follows the happy path draft → pending → approved → sent → accepted → hire', () => {
    expect(canOffer('submit', 'draft')).toBe(true);
    expect(canOffer('approve', 'pending_approval')).toBe(true);
    expect(canOffer('send', 'approved')).toBe(true);
    expect(canOffer('respond', 'sent')).toBe(true);
    expect(canOffer('hire', 'accepted')).toBe(true);
  });

  it('only lets drafts and rejected offers be edited in place; sent offers are revised', () => {
    expect(allowedOfferActions('draft')).toContain('edit');
    expect(allowedOfferActions('rejected')).toContain('edit');
    for (const status of ['pending_approval', 'approved', 'sent'] as const) expect(canOffer('edit', status)).toBe(false);
    expect(canOffer('revise', 'sent')).toBe(true);
    expect(canOffer('revise', 'approved')).toBe(false);
  });

  it('cannot send before approval or respond to an unsent offer', () => {
    expect(canOffer('send', 'draft')).toBe(false);
    expect(canOffer('send', 'pending_approval')).toBe(false);
    expect(canOffer('respond', 'approved')).toBe(false);
  });

  it('throws a ConflictError with the stable API code', () => {
    expect(() => assertOffer('edit', 'sent')).toThrow(ConflictError);
    try {
      assertOffer('send', 'draft');
    } catch (error) {
      expect((error as ConflictError & { code: string }).code).toBe('OFFER_NOT_APPROVED');
    }
    try {
      assertOffer('revise', 'pending_approval', { offerId: 'o1' });
    } catch (error) {
      expect((error as ConflictError & { code: string }).code).toBe('OFFER_EXISTS');
    }
    expect(() => assertOffer('withdraw', 'sent')).not.toThrow();
  });

  it('derives the status after approval decisions', () => {
    expect(statusAfterDecisions([])).toBe('approved');
    expect(statusAfterDecisions([{ status: 'approved' }, { status: 'pending' }])).toBe('pending_approval');
    expect(statusAfterDecisions([{ status: 'approved' }, { status: 'rejected' }, { status: 'pending' }])).toBe('rejected');
    expect(statusAfterDecisions([{ status: 'approved' }, { status: 'skipped' }])).toBe('approved');
  });

  it('finds the lowest pending approval step regardless of order', () => {
    expect(
      currentApprovalStep([
        { status: 'pending', step: 3 },
        { status: 'approved', step: 1 },
        { status: 'pending', step: 2 },
      ]),
    ).toBe(2);
    expect(currentApprovalStep([{ status: 'approved', step: 1 }])).toBeNull();
  });

  it('expires sent offers only after the expiry date', () => {
    expect(isOfferExpired({ status: 'sent', expiresAt: '2026-01-10' }, '2026-01-10')).toBe(false);
    expect(isOfferExpired({ status: 'sent', expiresAt: '2026-01-10' }, '2026-01-11')).toBe(true);
    expect(isOfferExpired({ status: 'sent', expiresAt: null }, '2099-01-01')).toBe(false);
    expect(isOfferExpired({ status: 'accepted', expiresAt: '2020-01-01' }, '2026-01-01')).toBe(false);
  });
});
