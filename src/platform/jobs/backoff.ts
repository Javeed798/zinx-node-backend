export type BackoffPolicy = { baseMs: number; capMs: number; jitter: number };

/** Exponential backoff `base × 2^(attempt−1)`, capped, with ±`jitter` proportional spread. */
export function exponentialBackoff(attempt: number, policy: BackoffPolicy, random: () => number = Math.random): number {
  const exp = policy.baseMs * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(policy.capMs, exp);
  return Math.round(capped * (1 - policy.jitter + random() * policy.jitter * 2));
}

/** What to do with a work item after a failed attempt. */
export function retryDecision(
  attempts: number,
  maxAttempts: number,
  policy: BackoffPolicy,
  random?: () => number,
): { status: 'failed' } | { status: 'pending'; delayMs: number } {
  return attempts >= maxAttempts ? { status: 'failed' } : { status: 'pending', delayMs: exponentialBackoff(attempts, policy, random) };
}
