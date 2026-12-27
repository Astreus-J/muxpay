import "reflect-metadata";
import { StrKey } from "@stellar/stellar-sdk";
import { Test, type TestingModule } from "@nestjs/testing";
import type { GetEventsRequest, GetEventsResponse } from "@muxpay/stellar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexerAppModule } from "../app.module.js";
import { TEST_ENV } from "../common/test-config.js";
import { PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import { ShutdownController } from "../common/shutdown.js";
import { PrismaService } from "../database/prisma.service.js";
import type { EventPage, EventSource, PageSink } from "./indexer-loop.js";
import { IndexerService } from "./indexer.service.js";
import { StreamLockLostError } from "./stream-errors.js";
import { PaymentMatcher } from "./payment-matcher.js";
import { PostgresPageSink } from "./postgres-page-sink.js";
import { EVENT_SOURCE, NEW_EVENTS_HANDLER, PAGE_SINK } from "./tokens.js";

/**
 * The indexer entry point with its real wiring (module graph, hooks, shutdown order) and fakes only at the edges:
 * the node, the processing step, and the connections that would need servers.
 */

const contract = (n: number): string => StrKey.encodeContract(Buffer.from([n, ...new Array<number>(31).fill(9)]));
const CURSOR = "0000000429496729600-0000000000"; // ledger 100

function node(): EventSource & { requests: GetEventsRequest[] } {
  const requests: GetEventsRequest[] = [];
  return {
    requests,
    getHealth: () => Promise.resolve({ status: "healthy", latestLedger: 100, oldestLedger: 2, ledgerRetentionWindow: 99 }),
    getEvents: (request): Promise<GetEventsResponse> => {
      requests.push(request);
      return Promise.resolve({ events: [], cursor: CURSOR, latestLedger: 100, oldestLedger: 2 });
    },
  };
}

interface Built {
  app: TestingModule;
  order: string[];
  source: ReturnType<typeof node>;
}

describe("indexer entry point", () => {
  beforeEach(() => {
    for (const [name, value] of Object.entries(TEST_ENV)) vi.stubEnv(name, value);
    vi.stubEnv("INDEXER_POLL_INTERVAL_MS", "100");
    vi.stubEnv("LOG_LEVEL", "silent");
    // Not the shell's: the runbook has the reader export `.env`, whose `INDEXER_START_LEDGER` this test must not see (RL-03).
    vi.stubEnv("INDEXER_START_LEDGER", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function build(options: { sink: PageSink; assetIds: string[] }): Promise<Built> {
    const order: string[] = [];
    const source = node();
    const prisma = {
      asset: { findMany: () => Promise.resolve(options.assetIds.map((sacContractId) => ({ sacContractId }))) },
      onModuleDestroy: (): void => void order.push("database closed"),
    };
    const app = await Test.createTestingModule({ imports: [IndexerAppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(PG_POOL)
      .useValue({ end: () => Promise.resolve() })
      .overrideProvider(REDIS_CLIENT)
      .useValue({ quit: () => Promise.resolve("OK") })
      .overrideProvider(EVENT_SOURCE)
      .useValue(source)
      .overrideProvider(PAGE_SINK)
      .useValue(options.sink)
      .compile();
    return { app, order, source };
  }

  it("starts the loop when the application starts and asks the node for the registered SACs", async () => {
    const pages: EventPage[] = [];
    const sink: PageSink = {
      resumeCursor: () => Promise.resolve(null),
      accept: (page) => {
        pages.push(page);
        return Promise.resolve();
      },
    };
    const { app, source } = await build({ sink, assetIds: [contract(2), contract(1)] });

    await app.init();
    await vi.waitFor(() => expect(pages.length).toBeGreaterThan(0));

    expect(source.requests[0]?.filters[0]?.contractIds).toEqual([contract(1), contract(2)].sort());
    expect(source.requests[0]).toMatchObject({ startLedger: 100, limit: 1000 });
    await app.close();
  });

  it("takes the page limit, the poll interval and the start ledger from the environment", async () => {
    vi.stubEnv("INDEXER_PAGE_LIMIT", "250");
    vi.stubEnv("INDEXER_POLL_INTERVAL_MS", "100");
    vi.stubEnv("INDEXER_START_LEDGER", "77");
    const pages: EventPage[] = [];
    const sink: PageSink = {
      resumeCursor: () => Promise.resolve(null),
      accept: (page) => {
        pages.push(page);
        return Promise.resolve();
      },
    };
    const { app, source } = await build({ sink, assetIds: [contract(1)] });

    await app.init();
    // the poll interval is 100 ms: a second request follows well within a second
    await vi.waitFor(() => expect(source.requests.length).toBeGreaterThan(1), { timeout: 1500 });

    expect(source.requests[0]).toMatchObject({ startLedger: 77, limit: 250 });
    expect(source.requests[1]).toMatchObject({ cursor: CURSOR, limit: 250 });
    await app.close();
  });

  it("stops the loop, finishing the page it holds, before the database connection closes", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const sink: PageSink = {
      resumeCursor: () => Promise.resolve(null),
      accept: async () => {
        order.push("page started");
        await held;
        order.push("page finished");
      },
    };
    const { app, order } = await build({ sink, assetIds: [contract(1)] });
    await app.init();
    await vi.waitFor(() => expect(order).toContain("page started"));

    const closing = app.close();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(order).toEqual(["page started"]); // the database is still open while the page is applied

    release();
    await closing;

    expect(order).toEqual(["page started", "page finished", "database closed"]);
  });

  it("builds the real sink for the configured network, with the payment matcher as its handler, and connects to nothing until it is asked to", async () => {
    vi.stubEnv("STELLAR_NETWORK", "mainnet");
    vi.stubEnv("STELLAR_RPC_URLS", "https://rpc.example.test");
    const app = await Test.createTestingModule({ imports: [IndexerAppModule] })
      .overrideProvider(PrismaService)
      .useValue({})
      .overrideProvider(PG_POOL)
      .useValue({ end: () => Promise.resolve() })
      .overrideProvider(REDIS_CLIENT)
      .useValue({ quit: () => Promise.resolve("OK") })
      .compile();

    const sink = app.get<PostgresPageSink>(PAGE_SINK);

    expect(sink).toBeInstanceOf(PostgresPageSink);
    expect(sink.streamKey).toBe("stellar:mainnet:sac-events");
    expect(app.get<PaymentMatcher>(NEW_EVENTS_HANDLER)).toBeInstanceOf(PaymentMatcher);
    expect((sink as unknown as { options: { handler: unknown; databaseUrl: string; network: string } }).options).toMatchObject({
      handler: app.get<PaymentMatcher>(NEW_EVENTS_HANDLER),
      databaseUrl: TEST_ENV["DATABASE_URL"],
      network: "mainnet",
    });
    await app.close();
  });

  it("gives the sink back after the loop has stopped and before the database closes", async () => {
    const holder: { built?: Built } = {};
    const sink: PageSink = {
      resumeCursor: () => Promise.resolve(null),
      accept: () => Promise.resolve(),
      close: () => {
        holder.built?.order.push("sink closed");
        return Promise.resolve();
      },
    };
    const built = await build({ sink, assetIds: [contract(1)] });
    holder.built = built;
    await built.app.init();
    await vi.waitFor(() => expect(built.source.requests.length).toBeGreaterThan(0));

    await built.app.close();

    expect(built.order).toEqual(["sink closed", "database closed"]);
  });

  it("asks the process to exit with an error when the stream lock is lost", async () => {
    const sink: PageSink = {
      resumeCursor: () => Promise.resolve(null),
      accept: () => Promise.reject(new StreamLockLostError("stellar:testnet:sac-events")),
    };
    const { app } = await build({ sink, assetIds: [contract(1)] });
    const shutdown = app.get(ShutdownController);

    await app.init();
    const request = await Promise.race([
      shutdown.requested,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no shutdown request")), 2000)),
    ]);

    expect(request).toEqual({ reason: "indexer failed", exitCode: 1 });
    expect(app.get(IndexerService).status().state).toBe("failed");
    await app.close();
  });

  it("asks the process to exit with an error when the registry does not fit one request", async () => {
    const sink: PageSink = { resumeCursor: () => Promise.resolve(null), accept: () => Promise.resolve() };
    const { app, source } = await build({ sink, assetIds: Array.from({ length: 26 }, (_, i) => contract(i + 1)) });
    const shutdown = app.get(ShutdownController);

    await app.init();
    const request = await Promise.race([
      shutdown.requested,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no shutdown request")), 2000)),
    ]);

    expect(request).toEqual({ reason: "indexer failed", exitCode: 1 });
    expect(source.requests).toEqual([]);
    expect(app.get(IndexerService).status().state).toBe("failed");
    await app.close();
  });
});
