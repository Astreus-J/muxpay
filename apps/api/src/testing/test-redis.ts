import { randomBytes } from "node:crypto";
import { Redis } from "ioredis";

/** Redis tests need a server. Locally they skip without REDIS_URL; CI must never skip them. */
export const redisUrl = process.env["REDIS_URL"];
export const shouldRunRedisTests = redisUrl !== undefined;
if (!shouldRunRedisTests && process.env["CI"] === "true") {
  throw new Error("REDIS_URL is required in CI: Redis tests must not be skipped");
}

export interface TestRedis {
  /** Every key it writes lives under `prefix`. */
  redis: Redis;
  /** For code that builds its own key names, such as the `prefix` option of BullMQ queues. */
  prefix: string;
  /** Deletes everything under the prefix, so a test file can start each test clean. */
  clear(): Promise<void>;
  /** Clears and disconnects. */
  close(): Promise<void>;
}

/**
 * A client scoped to a random key prefix on the server in REDIS_URL. One server serves every test file at once:
 * each gets its own prefix, so they cannot see or delete each other's keys, and nothing needs FLUSHALL.
 */
export async function createTestRedis(): Promise<TestRedis> {
  if (redisUrl === undefined) throw new Error("REDIS_URL is not set");
  const prefix = `muxpay_test_${randomBytes(6).toString("hex")}`;
  const redis = new Redis(redisUrl, { keyPrefix: `${prefix}:` });
  // A second client without keyPrefix: SCAN patterns and DEL names must be the full key names.
  const admin = new Redis(redisUrl);
  // Fail here, with the connection error, instead of in the first command of a test.
  await admin.ping();

  const clear = async (): Promise<void> => {
    const keys: string[] = [];
    for await (const batch of admin.scanStream({ match: `${prefix}*`, count: 200 })) keys.push(...(batch as string[]));
    if (keys.length > 0) await admin.del(...keys);
  };

  return {
    redis,
    prefix,
    clear,
    async close() {
      await clear();
      redis.disconnect();
      admin.disconnect();
    },
  };
}
