import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestRedis, redisUrl, shouldRunRedisTests, type TestRedis } from "./test-redis.js";

let first: TestRedis;
let second: TestRedis;

describe.skipIf(!shouldRunRedisTests)("test Redis", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    first = await createTestRedis();
    second = await createTestRedis();
  });
  afterAll(async () => {
    await first.close();
    await second.close();
  });

  it("keeps two clients apart: the same key name holds two different values", async () => {
    await first.redis.set("shared-name", "one");
    await second.redis.set("shared-name", "two");
    expect(await first.redis.get("shared-name")).toBe("one");
    expect(await second.redis.get("shared-name")).toBe("two");
  });

  it("clears only its own keys, including those other code writes under its prefix", async () => {
    await first.redis.set("mine", "1");
    await second.redis.set("theirs", "3");
    // What BullMQ does: it names its keys itself, starting with the prefix it was given.
    const unprefixed = new Redis(redisUrl ?? "");
    const queueKey = `${first.prefix}:bull:queue:id`;
    await unprefixed.set(queueKey, "2");

    await first.clear();

    expect(await first.redis.get("mine")).toBeNull();
    expect(await unprefixed.exists(queueKey)).toBe(0);
    expect(await second.redis.get("theirs")).toBe("3");
    unprefixed.disconnect();
  });

  it("clears its keys when it is closed", async () => {
    const third = await createTestRedis();
    await third.redis.set("gone", "1");
    await third.close();

    const probe = new Redis(redisUrl ?? "");
    expect(await probe.exists(`${third.prefix}:gone`)).toBe(0);
    probe.disconnect();
  });
});
