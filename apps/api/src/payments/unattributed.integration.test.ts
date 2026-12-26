import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import type { EventPage, IndexerLogger } from "../indexer/indexer-loop.js";
import { PaymentMatcher } from "../indexer/payment-matcher.js";
import { PostgresPageSink } from "../indexer/postgres-page-sink.js";
import { accountAddress, contractAddress, sacEvent } from "../testing/sac-events.js";
import { createTestApp, type TestApp } from "../testing/test-app.js";

/**
 * Money that cannot be attributed is still visible (UC-05): a transfer into a vault with no mux id, or with an id that
 * is nobody's, goes from the chain through the indexer's matcher into the API, with status `unattributed`, no customer,
 * and a place in the vault's totals. Real XDR events, the real sink and matcher, the real HTTP application.
 */

let db: TestDatabase;
let api: TestApp;
let seed = 40_000;
const next = (): number => ++seed;
let ledgerCounter = 7_000_000;

const quiet: IndexerLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  api = await createTestApp(db.url, db.prisma);
}, 60_000);
afterAll(async () => {
  if (api) await api.close();
  if (db) await db.drop();
});

interface Body {
  id: string;
  data: Record<string, unknown>[];
  nextCursor: string | null;
  assets: { assetId: string; total: string; attributed: string; unattributed: string; owedBack: string; outflows: string }[];
  [key: string]: unknown;
}
const get = async (path: string, key: string): Promise<{ status: number; body: Body }> => {
  const res = await api.call(path, { key });
  return { status: res.status, body: (await res.json()) as Body };
};

async function setup(name: string) {
  const seeded = await api.tenantKey(name);
  const n = next() * 10; // room for the addresses derived from it below
  const sac = contractAddress(n);
  const vaultAddress = contractAddress(n + 1);
  const asset = await db.prisma.asset.create({ data: { network: "testnet", sacContractId: sac, code: "MUXUSD", issuer: accountAddress(n), decimals: 7 } });
  const vault = await db.prisma.vault.create({
    data: { tenantId: seeded.tenantId, network: "testnet", contractId: vaultAddress, wasmHash: fakeWasmHash(n), status: "verified" },
  });
  await db.prisma.vaultAsset.create({ data: { vaultId: vault.id, assetId: asset.id } });
  const customer = await db.prisma.customer.create({ data: { tenantId: seeded.tenantId } });
  await db.prisma.destination.create({
    data: { tenantId: seeded.tenantId, customerId: customer.id, vaultId: vault.id, muxId: "7", wAddress: fakeStrkey("W", n) },
  });
  return { key: seeded.key, tenantId: seeded.tenantId, sac, vaultAddress, assetId: asset.id, vaultId: vault.id, customerId: customer.id };
}

/** Sends events to the indexer as one page and waits for it to be stored. */
async function index(sac: string, events: ReturnType<typeof sacEvent>[]): Promise<void> {
  const sink = new PostgresPageSink({
    prisma: db.prisma,
    databaseUrl: db.url,
    network: "testnet",
    handler: new PaymentMatcher({ network: "testnet", logger: quiet }),
    logger: quiet,
    streamKey: `test:unattributed-${next()}`,
    lockRetryMs: 20,
  });
  try {
    await sink.resumeCursor(new AbortController().signal);
    const page: EventPage = {
      events,
      cursor: events[events.length - 1]?.id ?? "",
      previousCursor: null,
      latestLedger: 1_000_000,
      oldestLedger: 2,
      contractIds: [sac],
    };
    await sink.accept(page);
  } finally {
    await sink.close();
  }
}

const ledger = (): number => (ledgerCounter += 10);

describe.skipIf(!shouldRunDatabaseTests)("unattributed payments through the API", { tags: ["integration"] }, () => {
  it("shows a plain transfer and an unknown mux id as unattributed, with no customer, and keeps the raw event link", async () => {
    const t = await setup("both-cases");
    const l = ledger();
    const plain = sacEvent({ sac: t.sac, ledger: l, to: t.vaultAddress, amount: 120n });
    const unknown = sacEvent({ sac: t.sac, ledger: l + 1, to: t.vaultAddress, amount: 30n, muxId: 999n });
    await index(t.sac, [plain, unknown]);

    const { status, body } = await get("/v1/payments?status=unattributed", t.key);
    expect(status).toBe(200);
    expect(body.data.map((p) => [p["eventId"], p["amount"], p["customerId"], p["destinationId"], p["status"]])).toEqual([
      [plain.id, "120", null, null, "unattributed"],
      [unknown.id, "30", null, null, "unattributed"],
    ]);
    // The event id on the payment is the key of the stored raw event: what a later manual assignment (P-07) starts from.
    const raw = await db.prisma.rawEvent.findMany({ where: { eventId: { in: body.data.map((p) => p["eventId"] as string) } } });
    expect(raw.map((r) => r.eventId).sort()).toEqual([plain.id, unknown.id].sort());
  });

  it("keeps attributed and unattributed payments apart under the status filter", async () => {
    const t = await setup("filter");
    const l = ledger();
    await index(t.sac, [
      sacEvent({ sac: t.sac, ledger: l, to: t.vaultAddress, amount: 10n, muxId: 7n }),
      sacEvent({ sac: t.sac, ledger: l + 1, to: t.vaultAddress, amount: 20n }),
    ]);
    const confirmed = await get("/v1/payments?status=confirmed", t.key);
    const unattributed = await get("/v1/payments?status=unattributed", t.key);
    expect(confirmed.body.data.map((p) => [p["amount"], p["customerId"]])).toEqual([["10", t.customerId]]);
    expect(unattributed.body.data.map((p) => [p["amount"], p["customerId"]])).toEqual([["20", null]]);
    expect((await get("/v1/payments", t.key)).body.data).toHaveLength(2);
  });

  it("counts unattributed money in the vault's totals and shows it apart", async () => {
    const t = await setup("totals");
    const l = ledger();
    await index(t.sac, [
      sacEvent({ sac: t.sac, ledger: l, to: t.vaultAddress, amount: 500n, muxId: 7n }), // attributed
      sacEvent({ sac: t.sac, ledger: l + 1, to: t.vaultAddress, amount: 120n }), // plain
      sacEvent({ sac: t.sac, ledger: l + 2, to: t.vaultAddress, amount: 30n, muxId: 999n }), // unknown id
    ]);

    const { status, body } = await get(`/v1/vaults/${t.vaultId}/balances`, t.key);
    expect(status).toBe(200);
    expect(body).toEqual({
      vaultId: t.vaultId,
      assets: [{ assetId: t.assetId, total: "650", attributed: "500", unattributed: "150", owedBack: "0", outflows: "0" }],
    });
    // Nobody's balance includes the unattributed part.
    const customer = await get(`/v1/customers/${t.customerId}/balances`, t.key);
    expect(customer.body["balances"]).toEqual([{ assetId: t.assetId, amount: "500" }]);
  });

  it("does not show another tenant's unattributed money, nor its vault totals", async () => {
    const [a, b] = [await setup("iso-a"), await setup("iso-b")];
    await index(a.sac, [sacEvent({ sac: a.sac, ledger: ledger(), to: a.vaultAddress, amount: 77n })]);

    expect((await get("/v1/payments?status=unattributed", b.key)).body.data).toEqual([]);
    const foreign = await get(`/v1/vaults/${a.vaultId}/balances`, b.key);
    const missing = await get("/v1/vaults/0192f1c0-7b1a-7000-8000-00000000dead/balances", b.key);
    expect(foreign.status).toBe(404);
    expect({ ...foreign.body, requestId: undefined }).toEqual({ ...missing.body, requestId: undefined });
    expect((await get("/v1/vaults/nope/balances", b.key)).status).toBe(400);
  });

  it("answers an empty list for a vault that has received nothing", async () => {
    const t = await setup("empty");
    const { status, body } = await get(`/v1/vaults/${t.vaultId}/balances`, t.key);
    expect(status).toBe(200);
    expect(body).toEqual({ vaultId: t.vaultId, assets: [] });
  });

  it("totals each asset on its own", async () => {
    const t = await setup("two-assets");
    const otherSac = contractAddress(next());
    const other = await db.prisma.asset.create({ data: { network: "testnet", sacContractId: otherSac, code: "MUXEUR", decimals: 7 } });
    await db.prisma.vaultAsset.create({ data: { vaultId: t.vaultId, assetId: other.id } });
    const l = ledger();
    await index(t.sac, [sacEvent({ sac: t.sac, ledger: l, to: t.vaultAddress, amount: 5n })]);
    await index(otherSac, [sacEvent({ sac: otherSac, ledger: l + 1, to: t.vaultAddress, amount: 9n, muxId: 7n })]);

    const { body } = await get(`/v1/vaults/${t.vaultId}/balances`, t.key);
    const byAsset = Object.fromEntries(body.assets.map((a) => [a.assetId, a]));
    expect(byAsset[t.assetId]).toMatchObject({ total: "5", attributed: "0", unattributed: "5" });
    expect(byAsset[other.id]).toMatchObject({ total: "9", attributed: "9", unattributed: "0" });
    const order = body.assets.map((a) => a.assetId);
    expect(order).toEqual([...order].sort());
  });

  it("totals each vault of a tenant on its own", async () => {
    const t = await setup("two-vaults");
    const second = await db.prisma.vault.create({
      data: { tenantId: t.tenantId, network: "testnet", contractId: contractAddress(next()), wasmHash: fakeWasmHash(next()), status: "verified" },
    });
    await db.prisma.vaultAsset.create({ data: { vaultId: second.id, assetId: t.assetId } });
    const l = ledger();
    await index(t.sac, [
      sacEvent({ sac: t.sac, ledger: l, to: t.vaultAddress, amount: 11n }),
      sacEvent({ sac: t.sac, ledger: l + 1, to: second.contractId, amount: 22n }),
    ]);
    const first = await get(`/v1/vaults/${t.vaultId}/balances`, t.key);
    const other = await get(`/v1/vaults/${second.id}/balances`, t.key);
    expect(first.body.assets).toEqual([{ assetId: t.assetId, total: "11", attributed: "0", unattributed: "11", owedBack: "0", outflows: "0" }]);
    expect(other.body.assets).toEqual([{ assetId: t.assetId, total: "22", attributed: "0", unattributed: "22", owedBack: "0", outflows: "0" }]);
  });
});
