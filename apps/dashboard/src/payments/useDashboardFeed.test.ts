import { describe, expect, it, vi } from "vitest";
import type { DashboardApi } from "../api/client.js";
import type { ListPaymentsQuery, Payment, PaymentPage } from "../api/types.js";
import { FEED_PAGE_LIMIT, PaymentHistory } from "./useDashboardFeed.js";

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
