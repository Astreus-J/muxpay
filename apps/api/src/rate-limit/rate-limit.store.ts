import type { Redis } from "ioredis";

/** One counted request: how many fell in the current window, and when the window ends. */
export interface RateLimitHit {
  readonly count: number;
  readonly resetMs: number;
}

/** Counts requests per bucket in fixed windows. Throws when the backing store is unreachable. */
export interface RateLimitStore {
  hit(bucket: string, windowMs: number): Promise<RateLimitHit>;
}

/**
 * Atomic fixed window: the first request in a window sets its expiry. A key left without one
 * (an expiry lost to a crash between the two commands) gets it on the next request.
 */
export const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

const KEY_PREFIX = "muxpay:rl:";

export class RedisRateLimitStore implements RateLimitStore {
  constructor(private readonly redis: Pick<Redis, "eval">) {}

  async hit(bucket: string, windowMs: number): Promise<RateLimitHit> {
    const reply = await this.redis.eval(HIT_SCRIPT, 1, KEY_PREFIX + bucket, windowMs);
    if (!Array.isArray(reply) || reply.length !== 2) throw new Error("rate limit store: unexpected reply");
    const [count, resetMs] = reply.map(Number);
    if (!Number.isSafeInteger(count) || !Number.isSafeInteger(resetMs)) throw new Error("rate limit store: unexpected reply");
    return { count: count as number, resetMs: resetMs as number };
  }
}
