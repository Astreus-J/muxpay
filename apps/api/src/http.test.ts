import "reflect-metadata";
import { Writable } from "node:stream";
import type { AddressInfo } from "node:net";
import { Body, Controller, Get, HttpStatus, type INestApplication, Param, Post } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "./app.module.js";
import { Public } from "./auth/decorators.js";
import { configureApp } from "./bootstrap.js";
import { AppException, ErrorCode } from "./common/errors.js";
import { createLogger } from "./common/logging.js";
import { Prisma } from "./generated/prisma/client.js";
import { testConfig } from "./common/test-config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "./common/tokens.js";

interface LogEntry {
  msg?: string;
  requestId?: string;
  err?: { message?: string };
  req?: { method?: string; path?: string };
  res?: { statusCode?: number };
}

interface OpenApiDocument {
  paths: Record<string, unknown>;
  components: {
    schemas: Record<string, { properties?: Record<string, unknown> }>;
  };
}

class EchoDto extends createZodDto(z.object({ name: z.string().min(1).describe("Customer name"), amount: z.string().regex(/^\d+$/) })) {}

// These tests are about error handling, not authentication (see auth.integration.test.ts).
@Public()
@Controller("test")
class TestController {
  @Post("echo")
  echo(@Body() body: EchoDto): EchoDto {
    return body;
  }

  @Get("domain-error")
  domainError(): never {
    throw new AppException(HttpStatus.UNPROCESSABLE_ENTITY, ErrorCode.VaultNotVerified, "Vault Wasm hash is not allow-listed.");
  }

  @Get("db/:code")
  dbError(@Param("code") code: string): never {
    throw new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on the fields: (\`contract_id\`) value=S3CR3T-VALUE`, {
      code,
      clientVersion: "test",
      meta: { target: ["contract_id"] },
    });
  }

  @Get("boom")
  boom(): never {
    throw new Error("connect ECONNREFUSED postgresql://muxpay:S3CR3T-PASSWORD@db:5432/muxpay at /srv/app/secret.ts:42");
  }
}

const config = testConfig({ PORT: 0, LOG_LEVEL: "debug" });

const pool = { query: vi.fn(), end: vi.fn() };
const redis = { ping: vi.fn(), quit: vi.fn() };
const logLines: string[] = [];

let app: INestApplication;
let base: string;

beforeAll(async () => {
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logLines.push(chunk.toString());
      done();
    },
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: [TestController] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(LOGGER)
    .useValue(createLogger("debug", stream))
    .overrideProvider(PG_POOL)
    .useValue(pool)
    .overrideProvider(REDIS_CLIENT)
    .useValue(redis)
    .compile();
  app = moduleRef.createNestApplication();
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer() as { address(): AddressInfo }).address().port}`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  logLines.length = 0;
  answerPool();
  redis.ping.mockReset().mockResolvedValue("PONG");
});

const idle = { status: "running", last_ledger: 1000, latest_ledger: 1004 };

/** Postgres answers `SELECT 1` and, for the readiness probe's `indexer` field, the cursor row. */
function answerPool(cursor: Record<string, unknown> | null = idle): void {
  pool.query.mockReset().mockImplementation((sql: string) => {
    if (sql.includes("chain_cursors")) return Promise.resolve({ rows: cursor === null ? [] : [{ updated_at: new Date(), ...cursor }] });
    return Promise.resolve({ rows: [{ "?column?": 1 }] });
  });
}

const get = (path: string, headers: Record<string, string> = {}) => fetch(base + path, { headers });
const json = (path: string, body: string, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

describe("error responses (RFC 9457)", () => {
  it("answers an unknown route with problem+json, a stable code and the request id", async () => {
    const res = await get("/v1/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: 404, title: "Not Found", code: "not_found", type: "urn:muxpay:problem:not_found" });
    expect(body.requestId).toBe(res.headers.get("x-request-id"));
  });

  it("rejects an invalid body with validation_failed and per-field errors", async () => {
    const res = await json("/v1/test/echo", JSON.stringify({ name: "", amount: 25 }));
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res.json()) as { code: string; errors: { path: string; code: string }[] };
    expect(body.code).toBe("validation_failed");
    expect(body.errors.map((e) => e.path).sort()).toEqual(["amount", "name"]);
  });

  it("accepts a valid body", async () => {
    const res = await json("/v1/test/echo", JSON.stringify({ name: "alice", amount: "250000000" }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ name: "alice", amount: "250000000" });
  });

  it("rejects malformed JSON as a 400 problem, not an HTML or stack response", async () => {
    const res = await json("/v1/test/echo", "{not json");
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(JSON.stringify(await res.json())).not.toMatch(/at .*\.(js|ts)/);
  });

  it("keeps a domain error's own status and code", async () => {
    const res = await get("/v1/test/domain-error");
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "vault_not_verified", detail: "Vault Wasm hash is not allow-listed." });
  });

  it("never leaks the message, stack or file paths of an unexpected error", async () => {
    const res = await get("/v1/test/boom");
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(JSON.parse(text)).toMatchObject({ status: 500, code: "internal_error", detail: "An unexpected error occurred." });
    for (const secret of ["S3CR3T-PASSWORD", "ECONNREFUSED", "secret.ts", "/srv/app", "stack"]) expect(text).not.toContain(secret);
  });

  it.each([
    ["P2002", 409, "conflict"],
    ["P2003", 409, "conflict"],
    ["P2025", 404, "not_found"],
    ["P2034", 500, "internal_error"],
  ])("maps database error %s to %i %s without echoing the database message", async (code, status, appCode) => {
    const res = await get(`/v1/test/db/${code}`);
    const text = await res.text();
    expect(res.status).toBe(status);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(JSON.parse(text)).toMatchObject({ status, code: appCode });
    for (const leaked of ["S3CR3T-VALUE", "contract_id", "Unique constraint"]) expect(text).not.toContain(leaked);
  });

  it("logs the real error server-side with its request id", async () => {
    const res = await get("/v1/test/boom");
    const entry = logLines.map((l) => JSON.parse(l) as LogEntry).find((l) => l.msg === "request failed");
    expect(entry?.err?.message).toContain("ECONNREFUSED");
    expect(entry?.requestId).toBe(res.headers.get("x-request-id"));
  });
});

describe("request ids and log hygiene", () => {
  it("echoes a well-formed X-Request-Id", async () => {
    const res = await get("/health/live", { "x-request-id": "client-req-0001" });
    expect(res.headers.get("x-request-id")).toBe("client-req-0001");
  });

  it("replaces a malformed X-Request-Id instead of logging attacker-controlled text", async () => {
    const res = await get("/health/live", { "x-request-id": "bad id\twith spaces and a very long tail ".repeat(5) });
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("logs the request id and never the Authorization header or query string", async () => {
    const res = await get("/v1/test/domain-error?token=QUERY-SECRET", { authorization: "Bearer mpk_live_TOPSECRET", "x-api-key": "KEY-SECRET" });
    const requestId = res.headers.get("x-request-id");
    const all = logLines.join("");
    expect(all).toContain(requestId);
    for (const secret of ["TOPSECRET", "KEY-SECRET", "QUERY-SECRET", "authorization"]) expect(all).not.toContain(secret);
    const completed = logLines.map((l) => JSON.parse(l) as LogEntry).find((l) => l.msg === "request completed");
    expect(completed).toMatchObject({ requestId, req: { method: "GET", path: "/v1/test/domain-error" }, res: { statusCode: 422 } });
  });
});

describe("health", () => {
  it("live does not touch dependencies", async () => {
    pool.query.mockRejectedValue(new Error("down"));
    redis.ping.mockRejectedValue(new Error("down"));
    const res = await get("/health/live");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it("ready is 200 when Postgres and Redis answer", async () => {
    const res = await get("/health/ready");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ok",
      checks: { postgres: "ok", redis: "ok" },
      indexer: { health: "ok", lagLedgers: 4, lastLedger: 1000, latestLedger: 1004, reasons: [] },
    });
  });

  it("ready shows a lagging indexer as degraded and still answers 200: the API serves reads and writes without it", async () => {
    answerPool({ ...idle, latest_ledger: 1500 });
    const res = await get("/health/ready");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", indexer: { health: "degraded", lagLedgers: 500, reasons: ["lag"] } });
  });

  it("ready shows a gap as down and still answers 200", async () => {
    answerPool({ ...idle, status: "gap" });
    const res = await get("/health/ready");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", indexer: { health: "down", reasons: ["gap"] } });
  });

  it("ready says unknown for an indexer that never ran, and for a row it cannot read", async () => {
    answerPool(null);
    expect(await (await get("/health/ready")).json()).toMatchObject({ status: "ok", indexer: { health: "unknown", reasons: ["no_cursor"], lagLedgers: null } });
    answerPool({ status: "melting" });
    expect(await (await get("/health/ready")).json()).toMatchObject({ status: "ok", indexer: { health: "unknown", reasons: [], lagLedgers: null } });
  });

  it("ready does not fail because the indexer status query fails alone", async () => {
    pool.query.mockImplementation((sql: string) =>
      sql.includes("chain_cursors") ? Promise.reject(new Error("relation does not exist at /srv/secret")) : Promise.resolve({ rows: [{ "?column?": 1 }] }),
    );
    const res = await get("/health/ready");
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ status: "ok", indexer: { health: "unknown" } });
    expect(text).not.toContain("secret");
  });

  it.each([
    ["postgres", () => pool.query.mockRejectedValue(new Error("password authentication failed for user muxpay")), { postgres: "fail", redis: "ok" }],
    ["redis", () => redis.ping.mockRejectedValue(new Error("ECONNREFUSED 10.0.0.5:6379")), { postgres: "ok", redis: "fail" }],
  ])("ready is 503 when %s is down, without leaking the error", async (_name, breakIt, checks) => {
    breakIt();
    const res = await get("/health/ready");
    const text = await res.text();
    expect(res.status).toBe(503);
    expect(JSON.parse(text)).toMatchObject({ status: "unavailable", checks });
    for (const leaked of ["password", "ECONNREFUSED", "10.0.0.5"]) expect(text).not.toContain(leaked);
  });

  it("ready is 503 when a dependency hangs instead of waiting forever", async () => {
    redis.ping.mockImplementation(() => new Promise(() => {}));
    const started = Date.now();
    const res = await get("/health/ready");
    expect(res.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 10_000);
});

describe("OpenAPI", () => {
  it("serves the generated document at /v1/openapi.json with Zod constraints", async () => {
    const res = await get("/v1/openapi.json");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as OpenApiDocument;
    expect(Object.keys(doc.paths)).toContain("/v1/test/echo");
    expect(doc.components.schemas.EchoDto?.properties?.name).toMatchObject({ minLength: 1, description: "Customer name" });
  });

  it("does not advertise the framework", async () => {
    expect((await get("/health/live")).headers.get("x-powered-by")).toBeNull();
  });
});
