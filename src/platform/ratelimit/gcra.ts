/**
 * A named rate: `limit` requests per `windowMs`, all of which may arrive at once (burst = limit).
 * Requests are then admitted evenly, one every `windowMs / limit`.
 */
export type RatePolicy = { name: string; limit: number; windowMs: number };

export type RateDecision = {
  allowed: boolean;
  /** Requests that could still be made right now. */
  remaining: number;
  /** Milliseconds until the next request would be admitted (0 when allowed). */
  retryAfterMs: number;
  /** Milliseconds until the full quota is available again. */
  resetMs: number;
};

/**
 * Generic Cell Rate Algorithm (GCRA): the leaky-bucket rate limiter used by telecom networks and
 * Redis `CL.THROTTLE`. State is a single timestamp, the "theoretical arrival time" (TAT), so it is
 * O(1) per key, has no window-boundary bursts (unlike fixed windows), and maps onto one atomic
 * Redis script. Returns the decision and the TAT to store (unchanged when denied).
 */
export function gcra(storedTat: number | null, now: number, policy: RatePolicy, cost = 1): { decision: RateDecision; tat: number } {
  const interval = policy.windowMs / policy.limit;
  const tat = Math.max(storedTat ?? now, now);
  const next = tat + interval * cost;
  const allowAt = next - policy.windowMs;
  if (now < allowAt) {
    return {
      tat,
      decision: { allowed: false, remaining: Math.max(0, Math.floor((policy.windowMs - (tat - now)) / interval)), retryAfterMs: Math.ceil(allowAt - now), resetMs: Math.ceil(tat - now) },
    };
  }
  return {
    tat: next,
    decision: { allowed: true, remaining: Math.max(0, Math.floor((policy.windowMs - (next - now)) / interval)), retryAfterMs: 0, resetMs: Math.ceil(next - now) },
  };
}

/** Same algorithm for Redis; the clock is Redis `TIME`, so instances need no clock sync. */
export const GCRA_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local interval = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local tat = tonumber(redis.call('GET', KEYS[1]) or now)
if tat < now then tat = now end
local nxt = tat + interval * cost
local allow_at = nxt - window
if now < allow_at then
  return {0, math.max(0, math.floor((window - (tat - now)) / interval)), math.ceil(allow_at - now), math.ceil(tat - now)}
end
redis.call('SET', KEYS[1], tostring(nxt), 'PX', math.max(1, math.ceil(nxt - now)))
return {1, math.max(0, math.floor((window - (nxt - now)) / interval)), 0, math.ceil(nxt - now)}`;
