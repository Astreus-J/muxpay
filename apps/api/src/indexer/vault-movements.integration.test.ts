import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { MAX_I128 } from "../ledger/amounts.js";
import { postMovement } from "../ledger/movement-posting.js";
import { customerBalance, unattributedBalance, vaultHoldings, vaultOutflows } from "../ledger/balances.js";
import { accountAddress, contractAddress, removalEvent, sacEvent } from "../testing/sac-events.js";
import { createTestApp, type TestApp } from "../testing/test-app.js";
import type { EventPage, IndexerLogger } from "./indexer-loop.js";
import type { NewEventsHandler } from "./new-events-handler.js";
import { PaymentMatcher } from "./payment-matcher.js";
import { PostgresPageSink } from "./postgres-page-sink.js";

/**
 * What leaves a vault (I-09), from the chain to the API: a `transfer` the vault sends (a `withdraw` or a `sweep`), a
 * `burn` and a `clawback` of its balance. Real XDR events, the real sink and matcher, the real HTTP application, an
 * asset that can be clawed back.
 */

let db: TestDatabase;
let api: TestApp;
let seed = 60_000;
const next = (): number => ++seed;
let ledgerCounter = 8_000_000;
const ledger = (): number => (ledgerCounter += 10);

interface Logged {
  level: string;
  fields: Record<string, unknown>;
  message: string;
}
const logs: Logged[] = [];
const logger: IndexerLogger = {
  debug: () => undefined,
  info: (fields, message) => void logs.push({ level: "info", fields, message }),
  warn: (fields, message) => void logs.push({ level: "warn", fields, message }),
  error: () => undefined,
};

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  api = await createTestApp(db.url, db.prisma);
}, 60_000);
afterAll(async () => {
  if (api) await api.close();
  if (db) await db.drop();
});

interface VaultBalances {
  vaultId: string;
  assets: { assetId: string; total: string; attributed: string; unattributed: string; outflows: string }[];
}

async function setup(name: string) {
  const seeded = await api.tenantKey(name);
  const n = next() * 10;
  const sac = contractAddress(n);
  const asset = await db.prisma.asset.create({ data: { network: "testnet", sacContractId: sac, code: "MUXUSD", issuer: accountAddress(n), decimals: 7 } });
  const vaultAddress = contractAddress(n + 1);
  const vault = await db.prisma.vault.create({
    data: { tenantId: seeded.tenantId, network: "testnet", contractId: vaultAddress, wasmHash: fakeWasmHash(n), status: "verified" },
  });
  await db.prisma.vaultAsset.create({ data: { vaultId: vault.id, assetId: asset.id } });
  const customer = await db.prisma.customer.create({ data: { tenantId: seeded.tenantId } });
  await db.prisma.destination.create({
    data: { tenantId: seeded.tenantId, customerId: customer.id, vaultId: vault.id, muxId: "7", wAddress: fakeStrkey("W", n) },
  });
  const wallet = accountAddress(n + 2);
  return { key: seeded.key, tenantId: seeded.tenantId, n, sac, assetId: asset.id, vaultAddress, vaultId: vault.id, customerId: customer.id, wallet };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Sends events to the indexer as one page and waits for it to be stored. */
async function index(sacs: string[], events: ReturnType<typeof sacEvent>[], handler?: NewEventsHandler): Promise<void> {
  const sink = new PostgresPageSink({
    prisma: db.prisma,
    databaseUrl: db.url,
    network: "testnet",
    handler: handler ?? new PaymentMatcher({ network: "testnet", logger }),
    logger,
    streamKey: `test:movements-${next()}`,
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
      contractIds: [...sacs].sort(),
    };
    await sink.accept(page);
  } finally {
    await sink.close();
  }
}

const deposit = (t: Setup, amount: bigint, over: { muxId?: bigint } = {}) =>
  sacEvent({ sac: t.sac, ledger: ledger(), to: t.vaultAddress, amount, from: t.wallet, ...(over.muxId === undefined ? {} : { muxId: over.muxId }) });
const sweep = (t: Setup, amount: bigint, to = t.wallet) => sacEvent({ sac: t.sac, ledger: ledger(), from: t.vaultAddress, to, amount });
const movementsOf = (t: Setup) => db.prisma.vaultMovement.findMany({ where: { vaultId: t.vaultId }, orderBy: { eventId: "asc" } });

async function balancesOf(t: Setup): Promise<VaultBalances["assets"]> {
  const res = await api.call(`/v1/vaults/${t.vaultId}/balances`, { key: t.key });
  expect(res.status).toBe(200);
  return ((await res.json()) as VaultBalances).assets;
}

describe.skipIf(!shouldRunDatabaseTests)("vault movements", { tags: ["integration"] }, () => {
  describe("an outflow: withdraw and sweep", () => {
    it("lowers the vault's holdings and nobody's balance, and records where it went", async () => {
      const t = await setup("outflow");
      await index([t.sac], [deposit(t, 100n, { muxId: 7n }), deposit(t, 30n)]);
      const out = sweep(t, 40n, accountAddress(t.n + 3));
      await index([t.sac], [out]);

      expect(await vaultHoldings(db.prisma, t.vaultId, t.assetId)).toBe(90n);
      expect(await vaultOutflows(db.prisma, t.vaultId, t.assetId)).toBe(40n);
      expect(await customerBalance(db.prisma, t.tenantId, t.customerId, t.assetId)).toBe(100n);
      expect(await unattributedBalance(db.prisma, t.vaultId, t.assetId)).toBe(30n);

      const [movement, ...rest] = await movementsOf(t);
      expect(rest).toEqual([]);
      expect(movement).toMatchObject({
        tenantId: t.tenantId,
        network: "testnet",
        eventId: out.id,
        vaultId: t.vaultId,
        assetId: t.assetId,
        kind: "outflow",
        counterparty: accountAddress(t.n + 3),
        txHash: out.txHash,
        ledger: out.ledger,
      });
      expect(movement?.amount.toFixed(0)).toBe("40");
      expect(movement?.occurredAt.toISOString()).toBe("2026-12-18T10:00:00.000Z");
    });

    it("books one balanced journal of the kind movement, tied to the movement and to no payment", async () => {
      const t = await setup("outflow-journal");
      await index([t.sac], [deposit(t, 100n), sweep(t, 25n)]);
      const [movement] = await movementsOf(t);
      if (movement === undefined) throw new Error("no movement");
      const journals = await db.prisma.journal.findMany({ where: { movementId: movement.id } });
      expect(journals).toHaveLength(1);
      expect(journals[0]).toMatchObject({ kind: "movement", paymentId: null, tenantId: t.tenantId });
      const postings = await db.prisma.posting.findMany({ where: { journalId: journals[0]?.id ?? "" }, include: { account: true } });
      const legs = postings.map((p) => [p.account.type, p.amount.toFixed(0)]).sort();
      expect(legs).toEqual([
        ["vault_holdings", "-25"],
        ["vault_outflows", "25"],
      ]);
    });

    it("makes no payment out of it", async () => {
      const t = await setup("outflow-no-payment");
      await index([t.sac], [deposit(t, 100n), sweep(t, 25n)]);
      expect(await db.prisma.payment.count({ where: { vaultId: t.vaultId } })).toBe(1);
    });

    it("keeps the exact amount of a transfer as large as an i128", async () => {
      const t = await setup("outflow-max");
      await index([t.sac], [deposit(t, MAX_I128), sweep(t, MAX_I128)]);
      expect(await vaultHoldings(db.prisma, t.vaultId, t.assetId)).toBe(0n);
      expect(await vaultOutflows(db.prisma, t.vaultId, t.assetId)).toBe(MAX_I128);
      expect((await movementsOf(t))[0]?.amount.toFixed(0)).toBe(MAX_I128.toString());
    });

    it("records several outflows of one page, in the node's order", async () => {
      const t = await setup("outflow-many");
      const l = ledger();
      const first = sacEvent({ sac: t.sac, ledger: l, from: t.vaultAddress, to: t.wallet, amount: 10n });
      const second = sacEvent({ sac: t.sac, ledger: l, index: 1, from: t.vaultAddress, to: accountAddress(t.n + 4), amount: 20n });
      await index([t.sac], [deposit(t, 100n), first, second]);
      expect((await movementsOf(t)).map((m) => [m.eventId, m.amount.toFixed(0), m.counterparty])).toEqual([
        [first.id, "10", t.wallet],
        [second.id, "20", accountAddress(t.n + 4)],
      ]);
      expect(await vaultHoldings(db.prisma, t.vaultId, t.assetId)).toBe(70n);
    });

    it("also records what the vault sends to another vault, which is a payment for the other one", async () => {
      const a = await setup("vault-to-vault-a");
      const b = await setup("vault-to-vault-b");
      // b holds a's asset too.
      await db.prisma.vaultAsset.create({ data: { vaultId: b.vaultId, assetId: a.assetId } });
      const event = sacEvent({ sac: a.sac, ledger: ledger(), from: a.vaultAddress, to: b.vaultAddress, amount: 15n });
      await index([a.sac], [deposit(a, 50n), event]);

      expect((await movementsOf(a)).map((m) => [m.eventId, m.kind, m.counterparty])).toEqual([[event.id, "outflow", b.vaultAddress]]);
      expect(await vaultHoldings(db.prisma, a.vaultId, a.assetId)).toBe(35n);
      expect(await vaultHoldings(db.prisma, b.vaultId, a.assetId)).toBe(15n);
      expect(await db.prisma.vaultMovement.count({ where: { vaultId: b.vaultId } })).toBe(0);
    });

    it.each([
      ["without a mux id", undefined],
      ["with a mux id", 7n],
    ])("leaves everything as it was when a vault sends to itself, %s", async (name, muxId) => {
      const t = await setup(`self-${name.replaceAll(" ", "-")}`);
      await index([t.sac], [deposit(t, 100n, { muxId: 7n })]);
      const before = await balancesOf(t);
      await index(
        [t.sac],
        [sacEvent({ sac: t.sac, ledger: ledger(), from: t.vaultAddress, to: t.vaultAddress, amount: 9n, ...(muxId === undefined ? {} : { muxId }) })],
      );

      expect(await balancesOf(t)).toEqual(before);
      expect(await customerBalance(db.prisma, t.tenantId, t.customerId, t.assetId)).toBe(100n);
      expect(await db.prisma.payment.count({ where: { vaultId: t.vaultId } })).toBe(1);
      expect(await movementsOf(t)).toEqual([]);
    });

    it("can take out more than the subledger saw come in (funds that were there before), and says so", async () => {
      const t = await setup("overdrawn");
      await index([t.sac], [deposit(t, 10n), sweep(t, 25n)]);
      expect(await vaultHoldings(db.prisma, t.vaultId, t.assetId)).toBe(-15n);
      expect(await balancesOf(t)).toEqual([{ assetId: t.assetId, total: "-15", attributed: "0", unattributed: "10", owedBack: "0", outflows: "25" }]);
    });
  });

  describe("burn and clawback", () => {
    it("records a burn of the vault's balance as a movement without a destination", async () => {
      const t = await setup("burn");
      const burn = removalEvent({ sac: t.sac, ledger: ledger(), from: t.vaultAddress, amount: 12n, kind: "burn" });
      await index([t.sac], [deposit(t, 100n, { muxId: 7n }), burn]);

      expect(await vaultHoldings(db.prisma, t.vaultId, t.assetId)).toBe(88n);
      expect(await customerBalance(db.prisma, t.tenantId, t.customerId, t.assetId)).toBe(100n);
      const [movement] = await movementsOf(t);
      expect(movement).toMatchObject({ eventId: burn.id, kind: "burn", counterparty: null, ledger: burn.ledger });
      expect(movement?.amount.toFixed(0)).toBe("12");
      expect(logs.some((l) => l.level === "warn" && l.message.startsWith("clawback") && l.fields.eventId === burn.id)).toBe(false);
    });

    it("records a clawback, flagged: its own kind and a warning that names it", async () => {
      const t = await setup("clawback");
      const clawback = removalEvent({ sac: t.sac, ledger: ledger(), from: t.vaultAddress, amount: 60n, kind: "clawback" });
      await index([t.sac], [deposit(t, 100n, { muxId: 7n }), clawback]);

      expect(await vaultHoldings(db.prisma, t.vaultId, t.assetId)).toBe(40n);
      // The issuer took the money; the books still say who was credited with what: reconciliation shows the difference.
      expect(await customerBalance(db.prisma, t.tenantId, t.customerId, t.assetId)).toBe(100n);
      const [movement] = await movementsOf(t);
      expect(movement).toMatchObject({ eventId: clawback.id, kind: "clawback", counterparty: null });
      const warning = logs.find((l) => l.level === "warn" && l.fields.eventId === clawback.id);
      expect(warning?.fields).toMatchObject({ vaultId: t.vaultId, assetId: t.assetId, amount: "60", movementId: movement?.id });
      expect(await db.prisma.vaultMovement.count({ where: { vaultId: t.vaultId, kind: "clawback" } })).toBe(1);
    });

    it("counts the movements of a page in its log line", async () => {
      const t = await setup("log");
      const before = logs.length;
      await index([t.sac], [deposit(t, 100n), sweep(t, 5n), removalEvent({ sac: t.sac, ledger: ledger(), from: t.vaultAddress, amount: 6n, kind: "burn" })]);
      const line = logs.slice(before).find((l) => l.message === "page matched");
      expect(line?.fields).toMatchObject({ confirmed: 0, unattributed: 1, movements: 2 });
    });
  });

  describe("what is not a movement of ours", () => {
    it("ignores a transfer or a burn from an address that is not a vault we follow", async () => {
      const t = await setup("not-ours");
      const stranger = contractAddress(t.n + 5);
      await index(
        [t.sac],
        [
          deposit(t, 100n),
          sacEvent({ sac: t.sac, ledger: ledger(), from: t.wallet, to: stranger, amount: 7n }),
          removalEvent({ sac: t.sac, ledger: ledger(), from: stranger, amount: 8n, kind: "clawback" }),
        ],
      );
      expect(await movementsOf(t)).toEqual([]);
    });

    it("ignores a vault that is not verified", async () => {
      const t = await setup("pending");
      await db.prisma.vault.update({ where: { id: t.vaultId }, data: { status: "pending" } });
      await index([t.sac], [sweep(t, 5n)]);
      expect(await movementsOf(t)).toEqual([]);
    });

    it("ignores an asset the vault does not hold, or holds disabled", async () => {
      const t = await setup("disabled");
      await db.prisma.vaultAsset.update({ where: { vaultId_assetId: { vaultId: t.vaultId, assetId: t.assetId } }, data: { enabled: false } });
      await index([t.sac], [sweep(t, 5n), removalEvent({ sac: t.sac, ledger: ledger(), from: t.vaultAddress, amount: 6n, kind: "burn" })]);
      expect(await movementsOf(t)).toEqual([]);
      expect(await db.prisma.journal.count({ where: { tenantId: t.tenantId } })).toBe(0);
    });

    it("ignores a zero amount", async () => {
      const t = await setup("zero");
      await index([t.sac], [sweep(t, 0n), removalEvent({ sac: t.sac, ledger: ledger(), from: t.vaultAddress, amount: 0n, kind: "burn" })]);
      expect(await movementsOf(t)).toEqual([]);
    });

    it("keeps a vault of another tenant out of this tenant's balances", async () => {
      const a = await setup("tenant-a");
      const b = await setup("tenant-b");
      await index([a.sac, b.sac], [deposit(a, 100n), deposit(b, 100n), sweep(a, 40n)]);
      expect((await balancesOf(b))[0]).toMatchObject({ total: "100", outflows: "0" });
      expect((await balancesOf(a))[0]).toMatchObject({ total: "60", outflows: "40" });
      const res = await api.call(`/v1/vaults/${a.vaultId}/balances`, { key: b.key });
      expect(res.status).toBe(404);
    });
  });

  describe("replay and failure", () => {
    it("writes nothing the second time the same page arrives", async () => {
      const t = await setup("replay");
      const page = [deposit(t, 100n), sweep(t, 25n)];
      await index([t.sac], page);
      const journals = await db.prisma.journal.count({ where: { tenantId: t.tenantId } });
      await index([t.sac], page);
      expect(await movementsOf(t)).toHaveLength(1);
      expect(await db.prisma.journal.count({ where: { tenantId: t.tenantId } })).toBe(journals);
      expect(await vaultHoldings(db.prisma, t.vaultId, t.assetId)).toBe(75n);
    });

    it("leaves nothing behind when the page fails after the movement was written", async () => {
      const t = await setup("rollback");
      const matcher = new PaymentMatcher({ network: "testnet", logger });
      const failing: NewEventsHandler = {
        handle: async (tx, batch) => {
          await matcher.handle(tx, batch);
          throw new Error("the page fails after the matcher");
        },
      };
      await expect(index([t.sac], [deposit(t, 100n), sweep(t, 25n)], failing)).rejects.toThrow("the page fails");
      expect(await movementsOf(t)).toEqual([]);
      expect(await db.prisma.journal.count({ where: { tenantId: t.tenantId } })).toBe(0);
      expect(await db.prisma.rawEvent.count({ where: { contractId: t.sac } })).toBe(0);
    });
  });

  describe("the vault balances of the API", () => {
    it("shows what left apart: it lowers the total and not what customers were credited", async () => {
      const t = await setup("api");
      await index(
        [t.sac],
        [
          deposit(t, 100n, { muxId: 7n }),
          deposit(t, 30n),
          sweep(t, 40n),
          removalEvent({ sac: t.sac, ledger: ledger(), from: t.vaultAddress, amount: 10n, kind: "clawback" }),
        ],
      );
      expect(await balancesOf(t)).toEqual([{ assetId: t.assetId, total: "80", attributed: "100", unattributed: "30", owedBack: "0", outflows: "50" }]);
    });

    it("shows a vault that has no outflow as before, with a zero", async () => {
      const t = await setup("api-none");
      await index([t.sac], [deposit(t, 100n, { muxId: 7n })]);
      expect(await balancesOf(t)).toEqual([{ assetId: t.assetId, total: "100", attributed: "100", unattributed: "0", owedBack: "0", outflows: "0" }]);
    });
  });
});

describe.skipIf(!shouldRunDatabaseTests)("vault movements: gaps", { tags: ["integration"] }, () => {
  it("books a clawback and a burn that arrive in a page with no transfer", async () => {
    const t = await setup("alone");
    await index([t.sac], [deposit(t, 100n, { muxId: 7n })]);
    await index([t.sac], [removalEvent({ sac: t.sac, ledger: ledger(), from: t.vaultAddress, amount: 60n, kind: "clawback" })]);
    await index([t.sac], [removalEvent({ sac: t.sac, ledger: ledger(), from: t.vaultAddress, amount: 5n, kind: "burn" })]);
    expect((await movementsOf(t)).map((m) => m.kind)).toEqual(["clawback", "burn"]);
    expect(await vaultHoldings(db.prisma, t.vaultId, t.assetId)).toBe(35n);
  });

  it("writes nothing when the same movement is posted again", async () => {
    const t = await setup("repost");
    await index([t.sac], [deposit(t, 100n), sweep(t, 25n)]);
    const [movement] = await movementsOf(t);
    if (movement === undefined) throw new Error("no movement");
    const again = await db.prisma.$transaction((tx) =>
      postMovement(tx, { tenantId: t.tenantId, movementId: movement.id, vaultId: t.vaultId, assetId: t.assetId, amount: 25n }),
    );
    expect(again.created).toBe(false);
    expect(await vaultHoldings(db.prisma, t.vaultId, t.assetId)).toBe(75n);
  });

  it("refuses a movement journal that also names a payment", async () => {
    const t = await setup("both");
    await index([t.sac], [deposit(t, 100n), sweep(t, 25n)]);
    const [movement] = await movementsOf(t);
    if (movement === undefined) throw new Error("no movement");
    const payment = await db.prisma.payment.findFirstOrThrow({ where: { vaultId: t.vaultId } });
    await expect(
      db.prisma.$executeRawUnsafe(
        `INSERT INTO journals (id, tenant_id, kind, movement_id, payment_id) VALUES (gen_random_uuid(), '${t.tenantId}', 'movement', '${movement.id}', '${payment.id}')`,
      ),
    ).rejects.toThrow("journals_movement_link");
  });
});
