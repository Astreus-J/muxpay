import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { InfrastructureModule } from "./infrastructure.module.js";

/** What happens to the shared connections when the process stops. */
describe("InfrastructureModule shutdown", () => {
  const stubs = (quit: () => Promise<unknown>, end: () => Promise<void> = () => Promise.resolve()) => {
    const pool = { end: vi.fn(end) };
    const redis = { quit: vi.fn(quit), disconnect: vi.fn() };
    return { pool, redis, module: new InfrastructureModule(pool as unknown as Pool, redis as unknown as Redis) };
  };

  it("closes the pool and quits Redis", async () => {
    const { module, pool, redis } = stubs(() => Promise.resolve("OK"));
    await module.onApplicationShutdown();
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(redis.quit).toHaveBeenCalledTimes(1);
    expect(redis.disconnect).not.toHaveBeenCalled();
  });

  it("disconnects Redis when QUIT fails, so a client that is reconnecting does not keep the process alive", async () => {
    const { module, redis } = stubs(() => Promise.reject(new Error("Stream isn't writeable and enableOfflineQueue options is false")));
    await expect(module.onApplicationShutdown()).resolves.toBeUndefined();
    expect(redis.disconnect).toHaveBeenCalledTimes(1);
  });

  it("still quits Redis when the pool will not close, and still returns", async () => {
    const { module, redis } = stubs(
      () => Promise.resolve("OK"),
      () => Promise.reject(new Error("pool already ended")),
    );
    await expect(module.onApplicationShutdown()).resolves.toBeUndefined();
    expect(redis.quit).toHaveBeenCalledTimes(1);
  });
});
