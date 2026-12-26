import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { StrKey } from "@stellar/stellar-sdk";
import { RpcClient } from "@muxpay/stellar";
import { afterEach, describe, expect, it } from "vitest";
import { IndexerLoop, type EventPage, type IndexerLogger, type PageSink } from "./indexer-loop.js";

/**
 * The loop with the real `RpcClient` over HTTP, against a loopback node that answers with the real response bodies
 * recorded from the public testnet RPC (S-01 fixture). The only invented parts are the second `getEvents` answer
 * (an empty page that does not move the cursor) and the registry.
 */

interface Recorded {
  results: Record<"getHealth" | "getEvents", { httpStatus: number; body: { result: Record<string, unknown> } }>;
}
const recorded = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../../packages/stellar/fixtures/rpc-responses-testnet.json", import.meta.url)), "utf8"),
) as Recorded;
const health = recorded.results.getHealth.body.result as { latestLedger: number };
const events = recorded.results.getEvents.body.result as { events: unknown[]; cursor: string; latestLedger: number; oldestLedger: number };

const silent: IndexerLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const contract = StrKey.encodeContract(Buffer.alloc(32, 5));

let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe("the loop over HTTP with real node responses", () => {
  it("reads the tip, requests the registered SAC, resumes with the cursor alone and delivers the real events untouched", async () => {
    const received: { method: string; params: Record<string, unknown> }[] = [];
    let eventCalls = 0;
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
      req.on("end", () => {
        const call = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
        received.push({ method: call.method, params: call.params });
        let result: unknown;
        if (call.method === "getHealth") result = recorded.results.getHealth.body.result;
        else {
          eventCalls += 1;
          // first the recorded page, then a page with nothing new whose cursor stays where it was
          result = eventCalls === 1 ? events : { ...events, events: [] };
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

    const pages: EventPage[] = [];
    const sink: PageSink = {
      resumeCursor: () => Promise.resolve(null),
      accept: (page) => {
        pages.push(page);
        return Promise.resolve();
      },
    };
    const loop: IndexerLoop = new IndexerLoop(
      new RpcClient({ endpoints: [url] }),
      { listSacContractIds: () => Promise.resolve([contract]) },
      sink,
      { pageLimit: 1000, pollIntervalMs: 100 },
      silent,
      {
        sleep: () => {
          void loop.stop();
          return Promise.resolve();
        },
      },
    );

    await loop.run();

    expect(received.map((r) => r.method)).toEqual(["getHealth", "getEvents", "getEvents"]);
    expect(received[1]?.params).toMatchObject({ startLedger: health.latestLedger, pagination: { limit: 1000 } });
    expect(received[1]?.params["filters"]).toEqual([
      {
        type: "contract",
        contractIds: [contract],
        topics: [
          ["AAAADwAAAAh0cmFuc2Zlcg==", "*", "*", "**"],
          ["AAAADwAAAARtaW50", "*", "**"],
          ["AAAADwAAAARidXJu", "*", "**"],
          ["AAAADwAAAAhjbGF3YmFjaw==", "*", "**"],
        ],
      },
    ]);
    expect(received[2]?.params).toMatchObject({ pagination: { cursor: events.cursor, limit: 1000 } });
    expect(received[2]?.params["startLedger"]).toBeUndefined();
    expect(received[2]?.params["endLedger"]).toBeUndefined();

    expect(pages).toHaveLength(2);
    expect(pages[0]?.events).toEqual(events.events);
    expect(pages[0]).toMatchObject({ cursor: events.cursor, previousCursor: null, latestLedger: events.latestLedger, oldestLedger: events.oldestLedger });
    expect(pages[1]).toMatchObject({ events: [], previousCursor: events.cursor, cursor: events.cursor });
  });
});
