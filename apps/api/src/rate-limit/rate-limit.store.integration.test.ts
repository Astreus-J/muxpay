import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestRedis, shouldRunRedisTests, type TestRedis } from "../testing/test-redis.js";
import { RedisRateLimitStore } from "./rate-limit.store.js";

describe.skipIf(!shouldRunRedisTests)("RedisRateLimitStore against Redis", { tags: ["integration"] }, () => {
  let test: TestRedis;
  let store: RedisRateLimitStore;
  const bucket = () => `test:${randomBytes(6).toString("hex")}`;
  // The test client prefixes every key, the script's KEYS included, so reads go through it too.
  const pttl = (name: string) => test.redis.pttl(`muxpay:rl:${name}`);

  beforeAll(async () => {
    test = await createTestRedis();
    store = new RedisRateLimitStore(test.redis);
  });

  beforeEach(async () => {
    await test.clear();
  });

  afterAll(async () => {
    await test.close();
  });

  it("counts hits in one window and reports the time left", async () => {
    const name = bucket();
    const first = await store.hit(name, 60_000);
    const second = await store.hit(name, 60_000);
    expect([first.count, second.count]).toEqual([1, 2]);
    expect(second.resetMs).toBeGreaterThan(55_000);
    expect(second.resetMs).toBeLessThanOrEqual(60_000);
    expect(await pttl(name)).toBeGreaterThan(0);
  });

  it("starts a new window after expiry", async () => {
    const name = bucket();
    await store.hit(name, 50);
    await store.hit(name, 50);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect((await store.hit(name, 50)).count).toBe(1);
  });

  it("does not extend the window on later hits", async () => {
    const name = bucket();
    await store.hit(name, 400);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect((await store.hit(name, 400)).count).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 250));
    // 500 ms after the first hit: its window is over, even though the second hit came 250 ms ago.
    expect((await store.hit(name, 400)).count).toBe(1);
  });

  it("gives a key that lost its expiry a new one", async () => {
    const name = bucket();
    await test.redis.set(`muxpay:rl:${name}`, "7");
    const hit = await store.hit(name, 60_000);
    expect(hit.count).toBe(8);
    expect(await pttl(name)).toBeGreaterThan(0);
  });

  it("does not lose hits under concurrency", async () => {
    const name = bucket();
    const hits = await Promise.all(Array.from({ length: 50 }, () => store.hit(name, 60_000)));
    expect(hits.map((h) => h.count).sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });
});
