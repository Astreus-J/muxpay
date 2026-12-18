import { describe, expect, it, vi } from "vitest";
import { HIT_SCRIPT, RedisRateLimitStore } from "./rate-limit.store.js";

describe("RedisRateLimitStore", () => {
  it("runs the hit script on a prefixed key with the window", async () => {
    const evalFn = vi.fn().mockResolvedValue([3, 41_000]);
    const hit = await new RedisRateLimitStore({ eval: evalFn }).hit("key:k1", 60_000);
    expect(hit).toEqual({ count: 3, resetMs: 41_000 });
    expect(evalFn).toHaveBeenCalledWith(HIT_SCRIPT, 1, "muxpay:rl:key:k1", 60_000);
  });

  it.each([[null], ["3"], [[3]], [[3, 1, 2]], [["x", 1]], [[1, 1.5]]])("refuses the unexpected reply %j", async (reply) => {
    const store = new RedisRateLimitStore({ eval: vi.fn().mockResolvedValue(reply) });
    await expect(store.hit("key:k1", 60_000)).rejects.toThrow(/unexpected reply/);
  });

  it("passes Redis errors on, so the guard can fail open or closed", async () => {
    const store = new RedisRateLimitStore({ eval: vi.fn().mockRejectedValue(new Error("Connection is closed.")) });
    await expect(store.hit("key:k1", 60_000)).rejects.toThrow(/Connection is closed/);
  });
});
