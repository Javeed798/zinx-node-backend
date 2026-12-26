import { ConflictError } from '../../errors/conflict-error.js';

export const OFFER_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected', 'sent', 'accepted', 'declined', 'expired', 'withdrawn', 'superseded'] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

/** Statuses that block a new offer for the same application (except `sent`, which a revision supersedes). */
export const OPEN_OFFER_STATUSES: readonly OfferStatus[] = ['draft', 'pending_approval', 'approved', 'rejected', 'sent'];
export const TERMINAL_OFFER_STATUSES: readonly OfferStatus[] = ['accepted', 'declined', 'expired', 'withdrawn', 'superseded'];

export type OfferAction = 'edit' | 'submit' | 'approve' | 'reject' | 'send' | 'revise' | 'withdraw' | 'respond' | 'expire' | 'hire';

type Rule = { from: readonly OfferStatus[]; code: string; message: string };

/**
 * Single source of truth for the offer lifecycle.
 *
 *   draft ──submit──▶ pending_approval ──approve(all steps)──▶ approved ──send──▶ sent ──respond──▶ accepted ──hire──▶ (employee)
 *     ▲                 │ reject                                   │                 │ ├──respond──▶ declined
 *     └──edit── rejected ◀┘                                         │                 │ ├──expire───▶ expired
 *                                                                   │                 │ └──revise───▶ superseded (+ new draft v+1)
 *   withdraw: draft | rejected | pending_approval | approved | sent ──▶ withdrawn
 */
const RULES: Record<OfferAction, Rule> = {
  edit: { from: ['draft', 'rejected'], code: 'OFFER_LOCKED', message: 'Only draft or rejected offers can be edited — create a revision instead' },
  submit: { from: ['draft'], code: 'OFFER_NOT_DRAFT', message: 'Only drafts can be submitted for approval' },
  approve: { from: ['pending_approval'], code: 'OFFER_NOT_PENDING', message: 'This offer is not awaiting approval' },
  reject: { from: ['pending_approval'], code: 'OFFER_NOT_PENDING', message: 'This offer is not awaiting approval' },
  send: { from: ['approved'], code: 'OFFER_NOT_APPROVED', message: 'Offers must be approved before they are sent' },
  revise: { from: ['sent'], code: 'OFFER_EXISTS', message: 'This candidate already has an offer in progress' },
  withdraw: { from: ['draft', 'rejected', 'pending_approval', 'approved', 'sent'], code: 'OFFER_CLOSED', message: 'This offer can no longer be withdrawn' },
  respond: { from: ['sent'], code: 'OFFER_CLOSED', message: 'This offer can no longer be answered' },
  expire: { from: ['sent'], code: 'OFFER_CLOSED', message: 'Only sent offers can expire' },
  hire: { from: ['accepted'], code: 'NO_ACCEPTED_OFFER', message: 'The candidate must accept an offer before they can be hired' },
};

export function canOffer(action: OfferAction, status: OfferStatus | string): boolean {
  return (RULES[action].from as readonly string[]).includes(status);
}

/** Throws the action's domain conflict (stable error code for clients) when the transition is illegal. */
export function assertOffer(action: OfferAction, status: OfferStatus | string, details?: Record<string, unknown>): void {
  if (!canOffer(action, status)) {
    const rule = RULES[action];
    throw new ConflictError(rule.code, rule.message, details);
  }
}

export function allowedOfferActions(status: OfferStatus | string): OfferAction[] {
  return (Object.keys(RULES) as OfferAction[]).filter((a) => canOffer(a, status));
}

/** Status after approval decisions: rejected as soon as anyone rejects, approved once every step approved. */
export function statusAfterDecisions(approvals: readonly { status: string }[]): Extract<OfferStatus, 'pending_approval' | 'approved' | 'rejected'> {
  if (approvals.some((a) => a.status === 'rejected')) return 'rejected';
  if (approvals.length === 0 || approvals.every((a) => a.status === 'approved' || a.status === 'skipped')) return 'approved';
  return 'pending_approval';
}

/** The approval step currently waiting (lowest step with a pending approver), or null. */
export function currentApprovalStep(approvals: readonly { status: string; step: number }[]): number | null {
  const pending = approvals.filter((a) => a.status === 'pending').map((a) => a.step);
  return pending.length ? Math.min(...pending) : null;
}

/** A sent offer is past its response window once the expiry date (inclusive) is behind `today` (YYYY-MM-DD). */
export function isOfferExpired(offer: { status: string; expiresAt: string | null }, today: string): boolean {
  return offer.status === 'sent' && offer.expiresAt !== null && offer.expiresAt.slice(0, 10) < today;
}
