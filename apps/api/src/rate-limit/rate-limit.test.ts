import "reflect-metadata";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { Controller, Get, type INestApplication, Post } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../app.module.js";
import { ApiKeyService } from "../auth/api-key.service.js";
import { Public } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import { configureApp } from "../bootstrap.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { createLogger } from "../common/logging.js";
import { testConfig } from "../common/test-config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import { ipPolicy, keyPolicies, RATE_LIMIT_STORE, RATE_LIMIT_WINDOW_MS, retryAfterSeconds, StrictRateLimit } from "./rate-limit.js";
import type { RateLimitHit, RateLimitStore } from "./rate-limit.store.js";

const LIMITS = { RATE_LIMIT_KEY_PER_MINUTE: 4, RATE_LIMIT_IP_PER_MINUTE: 12, RATE_LIMIT_STRICT_PER_MINUTE: 2 };

/** Fixed windows in memory, on a clock the tests move. */
class MemoryStore implements RateLimitStore {
  now = 0;
  failing = false;
  readonly buckets = new Map<string, { count: number; resetAt: number }>();
  readonly windows: number[] = [];

  hit(bucket: string, windowMs: number): Promise<RateLimitHit> {
    this.windows.push(windowMs);
    if (this.failing) return Promise.reject(new Error("connection refused"));
    let entry = this.buckets.get(bucket);
    if (entry === undefined || entry.resetAt <= this.now) {
      entry = { count: 0, resetAt: this.now + windowMs };
      this.buckets.set(bucket, entry);
    }
    entry.count += 1;
    return Promise.resolve({ count: entry.count, resetMs: entry.resetAt - this.now });
  }
}

@Controller("test-rate")
class TestController {
  @Public()
  @Get("public")
  open(): { ok: true } {
    return { ok: true };
  }

  @Get("normal")
  normal(): { ok: true } {
    return { ok: true };
  }

  @StrictRateLimit()
  @Post("strict")
  strict(): { ok: true } {
    return { ok: true };
  }
}

@StrictRateLimit()
@Controller("test-rate-class")
class StrictClassController {
  @Get()
  get(): { ok: true } {
    return { ok: true };
  }
}

const store = new MemoryStore();
const logLines: string[] = [];
let app: INestApplication;
let base: string;

/** Keys "Bearer key-<id>" authenticate as key <id>; anything else is a 401, like the real service. */
const fakeKeys = {
  authenticate(header: string | undefined): Promise<TenantContext> {
    const keyId = /^Bearer key-(\w+)$/.exec(header ?? "")?.[1];
    if (keyId === undefined) return Promise.reject(new AppException(401, ErrorCode.Unauthorized, "Missing or invalid API key."));
    return Promise.resolve({ tenantId: "t", keyId, scopes: ["read", "write"] });
  },
};

const call = (path: string, key?: string, method = "GET") =>
  fetch(`${base}/v1/test-rate${path}`, { method, headers: key === undefined ? {} : { authorization: `Bearer key-${key}` } });

async function statuses(count: number, request: () => Promise<Response>): Promise<number[]> {
  const result: number[] = [];
  for (let i = 0; i < count; i++) result.push((await request()).status);
  return result;
}

beforeAll(async () => {
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logLines.push(chunk.toString());
      done();
    },
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: [TestController, StrictClassController] })
    .overrideProvider(APP_CONFIG)
    .useValue(testConfig({ PORT: 0, LOG_LEVEL: "debug", ...LIMITS }))
    .overrideProvider(LOGGER)
    .useValue(createLogger("debug", stream))
    .overrideProvider(PG_POOL)
    .useValue({ query: vi.fn().mockResolvedValue({}), end: vi.fn() })
    .overrideProvider(REDIS_CLIENT)
    .useValue({ ping: vi.fn().mockResolvedValue("PONG"), quit: vi.fn() })
    .overrideProvider(ApiKeyService)
    .useValue(fakeKeys)
    .overrideProvider(RATE_LIMIT_STORE)
    .useValue(store)
    .compile();
  app = moduleRef.createNestApplication();
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer() as { address(): AddressInfo }).address().port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

beforeEach(() => {
  store.buckets.clear();
  store.windows.length = 0;
  store.now = 0;
  store.failing = false;
  logLines.length = 0;
});

describe("per-key limit", () => {
  it("answers 429 rate_limited with Retry-After once a key passes its limit", async () => {
    expect(await statuses(4, () => call("/normal", "a"))).toEqual([200, 200, 200, 200]);
    store.now = 20_500;
    const res = await call("/normal", "a");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("40");
    expect(res.headers.get("content-type")).toMatch(/^application\/problem\+json/);
    const problem = (await res.json()) as { code: string; status: number; type: string };
    expect(problem).toMatchObject({ code: "rate_limited", status: 429, type: "urn:muxpay:problem:rate_limited" });
  });

  it("sends Retry-After only on 429", async () => {
    expect((await call("/normal", "a")).headers.get("retry-after")).toBeNull();
  });

  it("counts each key on its own", async () => {
    await statuses(4, () => call("/normal", "a"));
    expect((await call("/normal", "a")).status).toBe(429);
    expect((await call("/normal", "b")).status).toBe(200);
  });

  it("lets the key in again when the window resets", async () => {
    await statuses(5, () => call("/normal", "a"));
    store.now = RATE_LIMIT_WINDOW_MS;
    expect((await call("/normal", "a")).status).toBe(200);
  });

  it("uses one-minute windows", async () => {
    await call("/normal", "a");
    expect(store.windows).toEqual([RATE_LIMIT_WINDOW_MS, RATE_LIMIT_WINDOW_MS]);
  });

  it("does not charge a key for a public route", async () => {
    await statuses(6, () => call("/public", "a"));
    expect(store.buckets.has("key:a")).toBe(false);
    expect((await call("/normal", "a")).status).toBe(200);
  });
});

describe("per-IP limit", () => {
  it("bounds traffic without a key: 429 after the IP limit", async () => {
    expect(await statuses(12, () => call("/public"))).toEqual(Array<number>(12).fill(200));
    const res = await call("/public");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
  });

  it("runs before authentication: bad keys are counted and then refused with 429, not 401", async () => {
    expect(await statuses(12, () => call("/normal", "bad key"))).toEqual(Array<number>(12).fill(401));
    expect((await call("/normal", "bad key")).status).toBe(429);
  });

  it("does not charge health probes, which often share an address with real traffic", async () => {
    expect(await statuses(30, () => fetch(`${base}/health/live`))).toEqual(Array<number>(30).fill(200));
    expect([...store.buckets.keys()]).toEqual([]);
  });

  it("charges the client's socket address", async () => {
    await call("/public");
    expect([...store.buckets.keys()]).toEqual(["ip:127.0.0.1"]);
  });

  it("covers every key from the same address", async () => {
    for (const key of ["a", "b", "c"]) await statuses(4, () => call("/normal", key));
    expect((await call("/normal", "d")).status).toBe(429);
  });
});

describe("strict profile", () => {
  it("allows fewer management calls per key, without touching the key's other routes", async () => {
    expect(await statuses(2, () => call("/strict", "a", "POST"))).toEqual([201, 201]);
    const res = await call("/strict", "a", "POST");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect((await call("/normal", "b")).status).toBe(200);
  });

  it("also counts towards the key's default limit", async () => {
    await statuses(2, () => call("/strict", "a", "POST"));
    await statuses(2, () => call("/normal", "a"));
    expect((await call("/normal", "a")).status).toBe(429);
  });

  it("applies to every route of a controller marked strict", async () => {
    const get = () => fetch(`${base}/v1/test-rate-class`, { headers: { authorization: "Bearer key-a" } });
    expect(await statuses(3, get)).toEqual([200, 200, 429]);
  });
});

describe("when Redis is unreachable", () => {
  it("fails open on ordinary routes", async () => {
    store.failing = true;
    expect((await call("/public")).status).toBe(200);
    expect((await call("/normal", "a")).status).toBe(200);
  });

  it("fails closed on management routes: 503 service_unavailable", async () => {
    store.failing = true;
    const res = await call("/strict", "a", "POST");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe("service_unavailable");
  });

  it("logs the outage without the client address or the bucket name", async () => {
    store.failing = true;
    await call("/normal", "k7");
    const outage = logLines.filter((line) => line.includes("rate limit store unavailable"));
    expect(outage.length).toBe(2);
    for (const line of outage) {
      expect(line).not.toContain("127.0.0.1");
      expect(line).not.toContain("ip:");
      expect(line).not.toContain("key:k7");
    }
  });
});

describe("policies", () => {
  const config = testConfig(LIMITS);

  it("builds the IP bucket, open on failure", () => {
    expect(ipPolicy(config, "203.0.113.9")).toEqual({ bucket: "ip:203.0.113.9", limit: 12, failClosed: false });
  });

  it("builds the key bucket, and the strict bucket only for strict routes", () => {
    expect(keyPolicies(config, "k1", false)).toEqual([{ bucket: "key:k1", limit: 4, failClosed: false }]);
    expect(keyPolicies(config, "k1", true)).toEqual([
      { bucket: "key:k1", limit: 4, failClosed: true },
      { bucket: "strict:k1", limit: 2, failClosed: true },
    ]);
  });

  it.each([
    [0, 1],
    [1, 1],
    [999, 1],
    [1000, 1],
    [1001, 2],
    [59_999, 60],
    [60_000, 60],
  ])("rounds %i ms up to a Retry-After of %i s", (ms, seconds) => {
    expect(retryAfterSeconds(ms)).toBe(seconds);
  });
});

describe("defaults", () => {
  it("are 120 per key, 600 per IP and 10 on management routes, per minute", () => {
    const config = testConfig();
    expect([config.RATE_LIMIT_KEY_PER_MINUTE, config.RATE_LIMIT_IP_PER_MINUTE, config.RATE_LIMIT_STRICT_PER_MINUTE]).toEqual([120, 600, 10]);
  });
});
