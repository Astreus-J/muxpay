import "reflect-metadata";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { vi } from "vitest";
import { AppModule } from "../app.module.js";
import { createTenantKey, type SeededKey } from "../auth/seed.js";
import { configureApp } from "../bootstrap.js";
import type { AppConfig } from "../common/config.js";
import { createLogger } from "../common/logging.js";
import { testConfig } from "../common/test-config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { RATE_LIMIT_STORE } from "../rate-limit/rate-limit.js";
import type { RateLimitStore } from "../rate-limit/rate-limit.store.js";

const PEPPER = "http-test-pepper-0123456789abcdef0123";

export interface RequestOptions {
  method?: string;
  key?: string;
  body?: unknown;
  /** Extra request headers, for example `idempotency-key`. */
  headers?: Record<string, string>;
}

export interface TestApp {
  app: INestApplication;
  /** Where the application listens (`http://127.0.0.1:<port>`), for a client that makes its own requests, such as the SDK. */
  baseUrl: string;
  prisma: PrismaClient;
  /** Sends a request to the running application, authenticated when a key is given. */
  call(path: string, options?: RequestOptions): Promise<Response>;
  /** The rate-limit buckets the application has counted against, in order (the store here never refuses). */
  rateLimitBuckets: string[];
  /** Creates a tenant with one API key. */
  tenantKey(name: string, scopes?: readonly ("read" | "write" | "admin")[]): Promise<SeededKey>;
  close(): Promise<void>;
}

/** The real HTTP application (AppModule and `configureApp`) on a test database, listening on a free port. */
export async function createTestApp(
  databaseUrl: string,
  prisma: PrismaClient,
  options: { rateLimitStore?: RateLimitStore; config?: Partial<AppConfig> } = {},
): Promise<TestApp> {
  const rateLimitBuckets: string[] = [];
  const config = testConfig({ PORT: 0, LOG_LEVEL: "silent", DATABASE_URL: databaseUrl, API_KEY_PEPPER: PEPPER, ...options.config });
  const builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(LOGGER)
    .useValue(createLogger("silent"))
    .overrideProvider(PG_POOL)
    .useValue({ query: vi.fn().mockResolvedValue({}), end: vi.fn() })
    .overrideProvider(REDIS_CLIENT)
    .useValue({ ping: vi.fn().mockResolvedValue("PONG"), quit: vi.fn() })
    // Redis is not running here, and the strict limit (admin routes) refuses requests when it cannot count: every request counts as the first.
    .overrideProvider(RATE_LIMIT_STORE)
    .useValue({
      hit: (bucket: string, windowMs: number) => {
        rateLimitBuckets.push(bucket);
        return Promise.resolve({ count: 1, resetMs: windowMs });
      },
    });
  if (options.rateLimitStore !== undefined) builder.overrideProvider(RATE_LIMIT_STORE).useValue(options.rateLimitStore);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${((app.getHttpServer() as Server).address() as AddressInfo).port}`;

  return {
    app,
    baseUrl: base,
    prisma,
    rateLimitBuckets,
    call: (path, { method = "GET", key, body, headers = {} } = {}) =>
      fetch(base + path, {
        method,
        headers: {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    tenantKey: (name, scopes = ["read", "write"]) => createTenantKey(prisma, PEPPER, { name, scopes }),
    close: () => app.close(),
  };
}
