/** Classic token bucket: `capacity` burst, refilled continuously at `perSecond`. */
export class TokenBucket {
  private tokens: number;
  private updatedAt: number;

  constructor(
    private readonly capacity: number,
    private readonly perSecond: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.updatedAt = now();
  }

  take(cost = 1): boolean {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.updatedAt) / 1000) * this.perSecond);
    this.updatedAt = t;
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

export type RateRule = { burst: number; perSecond: number };

/**
 * Per-connection limiter keyed by message type. Unknown types share the `default` rule.
 * Each key gets its own bucket so chatty-but-legitimate streams (CRDT updates, ICE
 * candidates) cannot starve control messages.
 */
export class KeyedRateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();
  private dropped = 0;

  constructor(
    private readonly rules: Readonly<Record<string, RateRule>> & { default: RateRule },
    private readonly now: () => number = Date.now,
  ) {}

  take(key: string): boolean {
    const ruleKey = Object.hasOwn(this.rules, key) ? key : 'default';
    let bucket = this.buckets.get(ruleKey);
    if (!bucket) {
      const rule = this.rules[ruleKey] as RateRule;
      bucket = new TokenBucket(rule.burst, rule.perSecond, this.now);
      this.buckets.set(ruleKey, bucket);
    }
    const ok = bucket.take();
    if (!ok) this.dropped += 1;
    return ok;
  }

  get droppedCount(): number {
    return this.dropped;
  }
}
