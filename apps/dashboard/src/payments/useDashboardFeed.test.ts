import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DashboardApi } from "../api/client.js";
import type { ListPaymentsQuery, Payment, PaymentPage, ReadyHealth } from "../api/types.js";
import { FEED_PAGE_LIMIT, PaymentHistory, useDashboardFeed, useLookups, useNewIds } from "./useDashboardFeed.js";

function payment(id: string, occurredAt: string): Payment {
  return {
    id,
    status: "confirmed",
    customerId: null,
    destinationId: null,
    vaultId: "v",
    assetId: "a",
    amount: "1",
    from: null,
    txHash: "ab".repeat(32),
    ledger: 1,
    eventId: "1-0",
    occurredAt,
  };
}

/** An API that lists `rows` oldest first, `FEED_PAGE_LIMIT` at a time, honouring `from` and `cursor` (an index). */
function fakeApi(rows: Payment[]): { api: DashboardApi; queries: ListPaymentsQuery[] } {
  const queries: ListPaymentsQuery[] = [];
  const listPayments = vi.fn((query: ListPaymentsQuery = {}): Promise<PaymentPage> => {
    queries.push(query);
    const matching = rows.filter((row) => query.from === undefined || Date.parse(row.occurredAt) >= Date.parse(query.from));
    const start = query.cursor === undefined ? 0 : Number(query.cursor);
    const limit = query.limit ?? 20;
    const data = matching.slice(start, start + limit);
    return Promise.resolve({ data, nextCursor: start + limit < matching.length ? String(start + limit) : null });
  });
  return { api: { listPayments } as unknown as DashboardApi, queries };
}

const at = (second: number): string => `2026-12-24T12:00:${String(second).padStart(2, "0")}.000Z`;

describe("PaymentHistory", () => {
  it("reads every page on the first poll and returns the newest first, even past one page", async () => {
    const rows = Array.from({ length: FEED_PAGE_LIMIT + 5 }, (_, i) =>
      payment(`p${String(i).padStart(4, "0")}`, `2026-12-24T12:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`),
    );
    const { api, queries } = fakeApi(rows);

    const got = await new PaymentHistory(api).poll();

    expect(got).toHaveLength(FEED_PAGE_LIMIT + 5);
    expect(got[0]?.id).toBe(`p${String(FEED_PAGE_LIMIT + 4).padStart(4, "0")}`);
    expect(got.at(-1)?.id).toBe("p0000");
    expect(queries).toEqual([{ limit: FEED_PAGE_LIMIT }, { limit: FEED_PAGE_LIMIT, cursor: String(FEED_PAGE_LIMIT) }]);
  });

  it("then asks only from the newest time it holds, and adds what is new once", async () => {
    const rows = [payment("p1", at(1)), payment("p2", at(2))];
    const { api, queries } = fakeApi(rows);
    const history = new PaymentHistory(api);
    await history.poll();

    rows.push(payment("p3", at(2)), payment("p4", at(5)));
    const got = await history.poll();

    expect(queries[1]).toEqual({ limit: FEED_PAGE_LIMIT, from: at(2) });
    expect(got.map((p) => p.id)).toEqual(["p4", "p3", "p2", "p1"]);
    expect((await history.poll()).map((p) => p.id)).toEqual(["p4", "p3", "p2", "p1"]);
    expect(queries[2]).toEqual({ limit: FEED_PAGE_LIMIT, from: at(5) });
  });

  it("starts from nothing when there are no payments yet", async () => {
    const { api, queries } = fakeApi([]);
    const history = new PaymentHistory(api);

    expect(await history.poll()).toEqual([]);
    expect(await history.poll()).toEqual([]);
    expect(queries).toEqual([{ limit: FEED_PAGE_LIMIT }, { limit: FEED_PAGE_LIMIT }]);
  });
});

describe("useDashboardFeed", () => {
  const health: ReadyHealth = { status: "ok", indexer: { health: "ok", lagLedgers: 1, lastLedger: 10, latestLedger: 11, reasons: [] } };

  it("counts only the unattributed payments, out of all that it holds", async () => {
    const rows = [
      { ...payment("p1", at(1)), status: "confirmed" as const },
      { ...payment("p2", at(2)), status: "unattributed" as const },
      { ...payment("p3", at(3)), status: "confirmed" as const },
      { ...payment("p4", at(4)), status: "reversed" as const },
    ];
    const { api } = fakeApi(rows);
    const readHealth = vi.fn(() => Promise.resolve(health));

    const { result } = renderHook(() => useDashboardFeed(Object.assign(api, { readHealth })));

    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(result.current.data?.payments).toHaveLength(4);
    expect(result.current.data?.unattributedCount).toBe(1);
    expect(result.current.data?.health).toEqual(health);
  });

  it("still shows the payments, with no health, when the probe cannot be read", async () => {
    const { api } = fakeApi([payment("p1", at(1))]);
    const readHealth = vi.fn(() => Promise.reject(new Error("probe down")));

    const { result } = renderHook(() => useDashboardFeed(Object.assign(api, { readHealth })));

    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(result.current.error).toBeNull();
    expect(result.current.data?.payments).toHaveLength(1);
    expect(result.current.data?.health).toBeNull();
  });
});

describe("useLookups", () => {
  it("maps each asset by id and each vault to its own network", async () => {
    const asset = { id: "a1", network: "mainnet", sacContractId: "C", code: "USDC", issuer: "G", decimals: 7 };
    const api = {
      listAssets: vi.fn(() => Promise.resolve({ data: [asset], nextCursor: null })),
      listVaults: vi.fn(() =>
        Promise.resolve({
          data: [
            { id: "v-main", network: "mainnet" },
            { id: "v-test", network: "testnet" },
          ],
          nextCursor: null,
        }),
      ),
    } as unknown as DashboardApi;

    const { result } = renderHook(() => useLookups(api));

    await waitFor(() => expect(result.current.assets.size).toBe(1));
    expect(result.current.assets.get("a1")?.code).toBe("USDC");
    expect(result.current.networks.get("v-main")).toBe("mainnet");
    expect(result.current.networks.get("v-test")).toBe("testnet");
  });
});

describe("useNewIds", () => {
  it("marks nothing new on the first answer, and then only the ids that were not there before", () => {
    const first = [payment("p1", at(1)), payment("p2", at(2))];
    const { result, rerender } = renderHook(({ payments }) => useNewIds(payments), { initialProps: { payments: first } });
    expect([...result.current]).toEqual([]);

    rerender({ payments: [payment("p3", at(3)), ...first] });
    expect([...result.current]).toEqual(["p3"]);

    rerender({ payments: [payment("p3", at(3)), ...first] });
    expect([...result.current]).toEqual([]);
  });
});
