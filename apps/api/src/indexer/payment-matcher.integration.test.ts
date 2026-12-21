import { WebhookEventSchema } from "@muxpay/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, failure, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { MAX_I128 } from "../ledger/amounts.js";
import { customerBalance, unattributedBalance, vaultHoldings } from "../ledger/balances.js";
import { insertPaymentRow } from "../testing/payment-rows.js";
import { accountAddress, contractAddress, eventIdAt, sacEvent, type SacEventSpec } from "../testing/sac-events.js";
import type { EventPage, IndexerLogger } from "./indexer-loop.js";
import type { NewEvents, NewEventsHandler } from "./new-events-handler.js";
import { PaymentMatcher } from "./payment-matcher.js";
import { PostgresPageSink } from "./postgres-page-sink.js";
import type { Prisma } from "../generated/prisma/client.js";

/**
 * The matcher inside the real sink, against a real Postgres: raw events, payments, journals and the cursor commit
 * together. The events are real XDR and go through the real parser; only the node is absent.
 */

let db: TestDatabase;
let seed = 10_000;
let ledgerCounter = 100;
const next = (): number => ++seed;

interface Logged {
  level: string;
  fields: Record<string, unknown>;
  message: string;
}
const logs: Logged[] = [];
const logger: IndexerLogger = {
  debug: (fields, message) => void logs.push({ level: "debug", fields, message }),
  info: (fields, message) => void logs.push({ level: "info", fields, message }),
  warn: (fields, message) => void logs.push({ level: "warn", fields, message }),
  error: (fields, message) => void logs.push({ level: "error", fields, message }),
};

interface Tenant {
  tenantId: string;
  vaultId: string;
  vault: string;
  customerId: string;
  /** Mux id 7 belongs to `customerId`. */
  destinationId: string;
}
interface World {
  /** The asset both tenants hold. */
  sac: string;
  assetId: string;
  a: Tenant;
  b: Tenant;
}

async function tenantWith(assetId: string, muxId: string): Promise<Tenant> {
  const n = next();
  const tenantId = (await db.prisma.tenant.create({ data: { name: `t${n}` } })).id;
  const contractId = contractAddress(n);
  const vaultId = (await db.prisma.vault.create({ data: { tenantId, network: "testnet", contractId, wasmHash: fakeWasmHash(n), status: "verified" } })).id;
  await db.prisma.vaultAsset.create({ data: { vaultId, assetId } });
  const customerId = (await db.prisma.customer.create({ data: { tenantId } })).id;
  const destinationId = (await db.prisma.destination.create({ data: { tenantId, customerId, vaultId, muxId, wAddress: fakeStrkey("W", n) } })).id;
  return { tenantId, vaultId, vault: contractId, customerId, destinationId };
}

async function world(): Promise<World> {
  const n = next();
  const sac = contractAddress(n);
  const assetId = (await db.prisma.asset.create({ data: { network: "testnet", sacContractId: sac, code: "MUXUSD", issuer: accountAddress(n), decimals: 7 } }))
    .id;
  return { sac, assetId, a: await tenantWith(assetId, "7"), b: await tenantWith(assetId, "7") };
}

/** One indexer stream: pages go in through the real sink, so the raw events, the matcher and the cursor share a transaction. */
class Stream {
  readonly streamKey = `test:matcher-${next()}`;
  readonly sink: PostgresPageSink;
  private cursor: string | null = null;
  private ready = false;

  constructor(
    private readonly sacs: string[],
    handler?: NewEventsHandler,
    network: "testnet" | "mainnet" = "testnet",
  ) {
    this.sink = new PostgresPageSink({
      prisma: db.prisma,
      databaseUrl: db.url,
      network,
      handler: handler ?? new PaymentMatcher({ network, logger }),
      logger,
      streamKey: this.streamKey,
      lockRetryMs: 20,
    });
  }

  /** The next free ledger. Event ids are unique per database, and every test shares one, so they must never repeat. */
  ledger(): number {
    ledgerCounter += 10;
    return ledgerCounter;
  }

  async accept(events: ReturnType<typeof sacEvent>[], options: { cursor?: string; previousCursor?: string | null } = {}): Promise<void> {
    if (!this.ready) {
      this.cursor = await this.sink.resumeCursor(new AbortController().signal);
      this.ready = true;
    }
    const last = events[events.length - 1];
    const page: EventPage = {
      events,
      cursor: options.cursor ?? last?.id ?? eventIdAt(ledgerCounter),
      previousCursor: options.previousCursor === undefined ? this.cursor : options.previousCursor,
      latestLedger: 1_000_000,
      oldestLedger: 2,
      contractIds: [...this.sacs].sort(),
    };
    await this.sink.accept(page);
    this.cursor = page.cursor;
  }

  close(): Promise<void> {
    return this.sink.close();
  }
}

const opened: Stream[] = [];
function stream(w: World, handler?: NewEventsHandler): Stream {
  const made = new Stream([w.sac], handler);
  opened.push(made);
  return made;
}

async function subscribe(tenantId: string, events: string[], status: "active" | "disabled" = "active"): Promise<string> {
  const row = await db.prisma.webhookEndpoint.create({
    data: {
      tenantId,
      url: `https://hooks.example.test/${next()}`,
      events,
      status,
      disabledAt: status === "disabled" ? new Date() : null,
      secretCiphertext: new Uint8Array(40),
      secretKeyId: `k_${"0".repeat(16)}`,
    },
  });
  return row.id;
}
const outboxOf = async (tenantId: string) => ({
  events: await db.prisma.webhookEvent.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
  deliveries: await db.prisma.webhookDelivery.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
});

const payments = (where: { tenantId?: string; vaultId?: string } = {}) =>
  db.prisma.payment.findMany({ where, orderBy: { eventId: "asc" }, include: { destination: true } });
const rawCount = async (ids: string[]): Promise<number> => db.prisma.rawEvent.count({ where: { eventId: { in: ids } } });
const storedCursor = async (key: string): Promise<string | undefined> => (await db.prisma.chainCursor.findUnique({ where: { streamKey: key } }))?.cursor;

describe.skipIf(!shouldRunDatabaseTests)("the payment matcher", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterEach(async () => {
    for (const made of opened.splice(0)) await made.close();
    logs.length = 0;
  });
  afterAll(async () => {
    if (db) await db.drop();
  });

  describe("what a page becomes", () => {
    it("decides every case of the issue in one page: ignore, plain, known id, unknown id, wrong asset, wrong vault", async () => {
      const w = await world();
      const otherAsset = contractAddress(next());
      await db.prisma.asset.create({ data: { network: "testnet", sacContractId: otherAsset, code: "OTHER", issuer: accountAddress(next()), decimals: 7 } });
      const s = new Stream([w.sac, otherAsset]);
      opened.push(s);
      const base = s.ledger();
      const at = (offset: number, spec: Omit<SacEventSpec, "ledger" | "index" | "sac"> & { sac?: string }) =>
        sacEvent({ sac: w.sac, ledger: base + offset, ...spec });
      const events = [
        at(0, { to: accountAddress(1), amount: 10n }), // into a wallet: ignore
        at(1, { to: w.a.vault, amount: 20n }), // plain into a vault: unattributed
        at(2, { to: w.a.vault, amount: 30n, muxId: 7n }), // known id: confirmed
        at(3, { to: w.a.vault, amount: 40n, muxId: 8n }), // unknown id: unattributed
        at(4, { to: w.a.vault, amount: 50n, muxId: 7n, sac: otherAsset }), // asset the vault does not hold: ignore
        at(5, { to: contractAddress(next()), amount: 60n, muxId: 7n }), // another contract, not a vault: ignore
      ];

      await s.accept(events);

      expect(await rawCount(events.map((e) => e.id))).toBe(6);
      const rows = await payments({ tenantId: w.a.tenantId });
      expect(rows.map((p) => [p.eventId, p.status, p.amount.toFixed(0), p.customerId, p.destinationId])).toEqual([
        [events[1]?.id, "unattributed", "20", null, null],
        [events[2]?.id, "confirmed", "30", w.a.customerId, w.a.destinationId],
        [events[3]?.id, "unattributed", "40", null, null],
      ]);
      expect(await db.prisma.payment.count({ where: { eventId: { in: [events[0]?.id ?? "", events[4]?.id ?? "", events[5]?.id ?? ""] } } })).toBe(0);
      // What happened to the page is in the log: the counts an operator would look at.
      const summary = logs.find((entry) => entry.message === "page matched");
      expect(summary?.fields).toEqual({
        events: 6,
        transfers: 6,
        confirmed: 1,
        unattributed: 2,
        movements: 0,
        ignored: { not_a_vault: 2, asset_not_held: 1 },
        webhookEvents: 3,
        webhookDeliveries: 0,
        unrecognized: 0,
      });
    });

    it("books each payment: the customer is credited, the rest waits as unattributed, the vault holds both", async () => {
      const w = await world();
      const s = stream(w);
      const l = s.ledger();
      await s.accept([
        sacEvent({ sac: w.sac, ledger: l, to: w.a.vault, amount: 500n, muxId: 7n }),
        sacEvent({ sac: w.sac, ledger: l + 1, to: w.a.vault, amount: 120n }),
        sacEvent({ sac: w.sac, ledger: l + 2, to: w.a.vault, amount: 3n, muxId: 99n }),
      ]);

      expect(await customerBalance(db.prisma, w.a.tenantId, w.a.customerId, w.assetId)).toBe(500n);
      expect(await unattributedBalance(db.prisma, w.a.vaultId, w.assetId)).toBe(123n);
      expect(await vaultHoldings(db.prisma, w.a.vaultId, w.assetId)).toBe(623n);
      const journals = await db.prisma.journal.findMany({ where: { tenantId: w.a.tenantId } });
      expect(journals).toHaveLength(3);
      expect(new Set(journals.map((j) => j.paymentId)).size).toBe(3);
    });

    it("records what the chain said: sender, hash, ledger, time, asset and vault", async () => {
      const w = await world();
      const s = stream(w);
      const l = s.ledger();
      const sender = accountAddress(next());
      const event = sacEvent({
        sac: w.sac,
        ledger: l,
        to: w.a.vault,
        amount: 77n,
        muxId: 7n,
        from: sender,
        txHash: "ef".repeat(32),
        closedAt: "2026-12-19T08:30:15Z",
      });
      await s.accept([event]);

      const [p] = await payments({ tenantId: w.a.tenantId });
      expect(p).toMatchObject({
        network: "testnet",
        eventId: event.id,
        vaultId: w.a.vaultId,
        assetId: w.assetId,
        fromAddress: sender,
        txHash: "ef".repeat(32),
        ledger: l,
        status: "confirmed",
      });
      expect(p?.occurredAt.toISOString()).toBe("2026-12-19T08:30:15.000Z");
    });

    it("keeps a mint, which has no sender", async () => {
      const w = await world();
      const s = stream(w);
      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), kind: "mint", to: w.a.vault, amount: 9n, muxId: 7n })]);
      const [p] = await payments({ tenantId: w.a.tenantId });
      expect(p).toMatchObject({ fromAddress: null, status: "confirmed", customerId: w.a.customerId });
    });

    it("keeps the largest amount and the largest mux id exactly", async () => {
      const w = await world();
      const maxMux = 2n ** 64n - 1n;
      await db.prisma.destination.create({
        data: { tenantId: w.a.tenantId, customerId: w.a.customerId, vaultId: w.a.vaultId, muxId: maxMux.toString(), wAddress: fakeStrkey("W", next()) },
      });
      const s = stream(w);
      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: MAX_I128, muxId: maxMux })]);

      const [p] = await payments({ tenantId: w.a.tenantId });
      expect(BigInt(p?.amount.toFixed(0) ?? "0")).toBe(MAX_I128);
      expect(p?.status).toBe("confirmed");
      expect(await customerBalance(db.prisma, w.a.tenantId, w.a.customerId, w.assetId)).toBe(MAX_I128);
    });

    it("sends mux id 0 to the lookup and, since no destination has it (ids start at 1), makes it unattributed", async () => {
      const w = await world();
      const s = stream(w);
      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 4n, muxId: 0n })]);
      expect((await payments({ tenantId: w.a.tenantId }))[0]).toMatchObject({ status: "unattributed", customerId: null, destinationId: null });
    });

    it("ignores a transfer that moved nothing", async () => {
      const w = await world();
      const s = stream(w);
      const event = sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 0n, muxId: 7n });
      await s.accept([event]);
      expect(await payments({ tenantId: w.a.tenantId })).toHaveLength(0);
      expect(await rawCount([event.id])).toBe(1);
    });

    it("makes one payment per event, also for several events of one ledger", async () => {
      const w = await world();
      const s = stream(w);
      const l = s.ledger();
      const events = [3n, 1n, 2n].map((amount, i) => sacEvent({ sac: w.sac, ledger: l, index: i, to: w.a.vault, amount }));
      await s.accept(events);
      const rows = await payments({ tenantId: w.a.tenantId });
      expect(rows.map((p) => [p.eventId, p.amount.toFixed(0)])).toEqual(events.map((e, i) => [e.id, ["3", "1", "2"][i]]));
    });
  });

  describe("which vaults count", () => {
    it("ignores a vault that is pending, disabled, or on another network", async () => {
      const w = await world();
      const mk = async (over: Record<string, string>): Promise<string> => {
        const n = next();
        const tenantId = (await db.prisma.tenant.create({ data: { name: `t${n}` } })).id;
        const contractId = contractAddress(n);
        const vaultId = (
          await db.prisma.vault.create({ data: { tenantId, network: "testnet", contractId, wasmHash: fakeWasmHash(n), status: "verified", ...over } })
        ).id;
        await db.prisma.vaultAsset.create({ data: { vaultId, assetId: w.assetId } });
        return contractId;
      };
      const pending = await mk({ status: "pending" });
      const disabled = await mk({ status: "disabled" });
      const mainnet = await mk({ network: "mainnet" });
      const s = stream(w);
      const l = s.ledger();
      const events = [pending, disabled, mainnet].map((to, i) => sacEvent({ sac: w.sac, ledger: l + i, to, amount: 5n }));
      await s.accept(events);

      expect(await rawCount(events.map((e) => e.id))).toBe(3);
      expect(await db.prisma.payment.count({ where: { eventId: { in: events.map((e) => e.id) } } })).toBe(0);
    });

    it("ignores an asset the vault holds but has disabled", async () => {
      const w = await world();
      await db.prisma.vaultAsset.update({ where: { vaultId_assetId: { vaultId: w.a.vaultId, assetId: w.assetId } }, data: { enabled: false } });
      const s = stream(w);
      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 5n })]);
      expect(await payments({ tenantId: w.a.tenantId })).toHaveLength(0);
    });

    it("follows a vault verified after the indexer started, from the next page", async () => {
      const w = await world();
      const n = next();
      const tenantId = (await db.prisma.tenant.create({ data: { name: `t${n}` } })).id;
      const contractId = contractAddress(n);
      const vaultId = (await db.prisma.vault.create({ data: { tenantId, network: "testnet", contractId, wasmHash: fakeWasmHash(n) } })).id;
      await db.prisma.vaultAsset.create({ data: { vaultId, assetId: w.assetId } });
      const s = stream(w);
      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: contractId, amount: 1n })]);
      expect(await payments({ vaultId })).toHaveLength(0);

      await db.prisma.vault.update({ where: { id: vaultId }, data: { status: "verified" } });
      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: contractId, amount: 2n })]);
      expect((await payments({ vaultId })).map((p) => p.amount.toFixed(0))).toEqual(["2"]);
    });
  });

  describe("tenants", () => {
    it("matches the same mux id in two vaults to two different customers, each in its own tenant", async () => {
      const w = await world();
      const s = stream(w);
      const l = s.ledger();
      await s.accept([
        sacEvent({ sac: w.sac, ledger: l, to: w.a.vault, amount: 11n, muxId: 7n }),
        sacEvent({ sac: w.sac, ledger: l + 1, to: w.b.vault, amount: 22n, muxId: 7n }),
      ]);

      const a = await payments({ tenantId: w.a.tenantId });
      const b = await payments({ tenantId: w.b.tenantId });
      expect(a.map((p) => [p.customerId, p.amount.toFixed(0)])).toEqual([[w.a.customerId, "11"]]);
      expect(b.map((p) => [p.customerId, p.amount.toFixed(0)])).toEqual([[w.b.customerId, "22"]]);
      expect(await customerBalance(db.prisma, w.a.tenantId, w.b.customerId, w.assetId)).toBe(0n);
    });

    it("does not give a tenant a payment for a mux id that only exists in another tenant's vault", async () => {
      const w = await world();
      await db.prisma.destination.create({
        data: { tenantId: w.b.tenantId, customerId: w.b.customerId, vaultId: w.b.vaultId, muxId: "55", wAddress: fakeStrkey("W", next()) },
      });
      const s = stream(w);
      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 9n, muxId: 55n })]);
      const [p] = await payments({ tenantId: w.a.tenantId });
      expect(p).toMatchObject({ status: "unattributed", customerId: null, destinationId: null });
    });
  });

  describe("replays and failures", () => {
    it("writes nothing the second time the same page arrives", async () => {
      const w = await world();
      const s = stream(w);
      const l = s.ledger();
      const events = [
        sacEvent({ sac: w.sac, ledger: l, to: w.a.vault, amount: 10n, muxId: 7n }),
        sacEvent({ sac: w.sac, ledger: l + 1, to: w.a.vault, amount: 20n }),
      ];
      await s.accept(events);
      const before = { payments: await db.prisma.payment.count(), journals: await db.prisma.journal.count(), postings: await db.prisma.posting.count() };

      // The same events again, as a page that overlaps the last one, with the cursor where it already is.
      await s.accept(events, { cursor: events[1]?.id ?? "" });

      expect({ payments: await db.prisma.payment.count(), journals: await db.prisma.journal.count(), postings: await db.prisma.posting.count() }).toEqual(
        before,
      );
      expect(await customerBalance(db.prisma, w.a.tenantId, w.a.customerId, w.assetId)).toBe(10n);
    });

    it("creates only the new payments when a page overlaps the previous one", async () => {
      const w = await world();
      const s = stream(w);
      const l = s.ledger();
      const first = sacEvent({ sac: w.sac, ledger: l, to: w.a.vault, amount: 1n });
      const second = sacEvent({ sac: w.sac, ledger: l + 1, to: w.a.vault, amount: 2n });
      const third = sacEvent({ sac: w.sac, ledger: l + 2, to: w.a.vault, amount: 4n });
      await s.accept([first, second]);
      await s.accept([second, third]);
      expect(await unattributedBalance(db.prisma, w.a.vaultId, w.assetId)).toBe(7n);
      expect(await payments({ tenantId: w.a.tenantId })).toHaveLength(3);
    });

    it("stores nothing of a page whose matching fails: no raw event, no payment, no journal, no cursor", async () => {
      const w = await world();
      const matcher = new PaymentMatcher({ network: "testnet", logger });
      let fail = true;
      const flaky: NewEventsHandler = {
        async handle(tx: Prisma.TransactionClient, batch: NewEvents) {
          await matcher.handle(tx, batch);
          if (fail) throw new Error("boom after the payments were written");
        },
      };
      const s = stream(w, flaky);
      const event = sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 31n, muxId: 7n });

      await expect(s.accept([event])).rejects.toThrow("boom");

      expect(await rawCount([event.id])).toBe(0);
      expect(await payments({ tenantId: w.a.tenantId })).toHaveLength(0);
      expect(await db.prisma.journal.count({ where: { tenantId: w.a.tenantId } })).toBe(0);
      expect(await storedCursor(s.streamKey)).toBeUndefined();

      fail = false;
      await s.accept([event], { previousCursor: null });
      expect((await payments({ tenantId: w.a.tenantId })).map((p) => p.amount.toFixed(0))).toEqual(["31"]);
    });

    it("reports an event of a registered SAC that it cannot read, keeps it raw, and makes no payment", async () => {
      const w = await world();
      const s = stream(w);
      const good = sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 5n });
      const broken = { ...sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 6n }), value: "AAAAAQ==" };
      await s.accept([broken, good]);

      expect(await rawCount([broken.id, good.id])).toBe(2);
      expect((await payments({ tenantId: w.a.tenantId })).map((p) => p.eventId)).toEqual([good.id]);
      const warning = logs.find((entry) => entry.level === "warn" && entry.message.startsWith("unrecognized event"));
      expect(warning?.fields).toMatchObject({ count: 1, eventIds: [broken.id] });
    });
  });

  describe("guards", () => {
    it("matches only against the registry the page was requested with: a SAC outside it is not ours", async () => {
      const w = await world();
      const stranger = contractAddress(next());
      await db.prisma.asset.create({ data: { network: "testnet", sacContractId: stranger, code: "OTHER", decimals: 7 } });
      const s = stream(w); // its registry is only w.sac
      const l = s.ledger();
      await s.accept([
        sacEvent({ sac: stranger, ledger: l, to: w.a.vault, amount: 5n, muxId: 7n }),
        sacEvent({ sac: w.sac, ledger: l + 1, to: w.a.vault, amount: 6n }),
      ]);
      expect((await payments({ tenantId: w.a.tenantId })).map((p) => p.amount.toFixed(0))).toEqual(["6"]);
    });

    it("stops instead of booking over a payment that already exists for an event the database had not stored", async () => {
      const w = await world();
      const matcher = new PaymentMatcher({ network: "testnet", logger });
      const event = sacEvent({ sac: w.sac, ledger: (ledgerCounter += 10), to: w.a.vault, amount: 5n });
      await db.pool.query(
        `INSERT INTO raw_events (network, event_id, ledger, closed_at, tx_hash, contract_id, topics, value) VALUES ('testnet', $1, $2, now(), $3, $4, '[]', 'AAAA')`,
        [event.id, event.ledger, event.txHash, w.sac],
      );
      await insertPaymentRow(db.pool, { tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: w.assetId, eventId: event.id });
      const page: EventPage = { events: [event], cursor: event.id, previousCursor: null, latestLedger: 1, oldestLedger: 1, contractIds: [w.sac] };

      await expect(db.prisma.$transaction((tx) => matcher.handle(tx, { events: [event], page }))).rejects.toThrow(
        /expected 1 new payments and the database created 0/,
      );
      expect(await db.prisma.payment.count({ where: { eventId: event.id } })).toBe(1);
    });
  });

  describe("more guards", () => {
    it("does not report broken events of contracts that are not in the registry: they are not ours", async () => {
      const w = await world();
      const stranger = contractAddress(next());
      const s = stream(w);
      const broken = { ...sacEvent({ sac: stranger, ledger: s.ledger(), to: w.a.vault, amount: 6n }), value: "AAAAAQ==" };
      await s.accept([broken]);
      expect(logs.filter((entry) => entry.level === "warn")).toEqual([]);
      expect(await rawCount([broken.id])).toBe(1);
    });

    it("refuses a close time it cannot read, instead of storing a wrong one", async () => {
      const w = await world();
      const matcher = new PaymentMatcher({ network: "testnet", logger });
      const event = sacEvent({ sac: w.sac, ledger: (ledgerCounter += 10), to: w.a.vault, amount: 5n, closedAt: "not a time" });
      const page: EventPage = { events: [event], cursor: event.id, previousCursor: null, latestLedger: 1, oldestLedger: 1, contractIds: [w.sac] };
      await expect(db.prisma.$transaction((tx) => matcher.handle(tx, { events: [event], page }))).rejects.toThrow(/unreadable close time/);
    });

    it("works on mainnet as it does on testnet, and a vault of the other network is not followed", async () => {
      const n = next();
      const sac = contractAddress(n);
      const assetId = (await db.prisma.asset.create({ data: { network: "mainnet", sacContractId: sac, code: "USDC", issuer: accountAddress(n), decimals: 7 } }))
        .id;
      const mk = async (network: "mainnet" | "testnet"): Promise<{ tenantId: string; vaultId: string; vault: string; customerId: string }> => {
        const m = next();
        const tenantId = (await db.prisma.tenant.create({ data: { name: `t${m}` } })).id;
        const vault = contractAddress(m);
        const vaultId = (await db.prisma.vault.create({ data: { tenantId, network, contractId: vault, wasmHash: fakeWasmHash(m), status: "verified" } })).id;
        await db.prisma.vaultAsset.create({ data: { vaultId, assetId } });
        const customerId = (await db.prisma.customer.create({ data: { tenantId } })).id;
        await db.prisma.destination.create({ data: { tenantId, customerId, vaultId, muxId: "7", wAddress: fakeStrkey("W", m) } });
        return { tenantId, vaultId, vault, customerId };
      };
      const [onMainnet, onTestnet] = [await mk("mainnet"), await mk("testnet")];
      const s = new Stream([sac], undefined, "mainnet");
      opened.push(s);
      const l = s.ledger();
      const events = [
        sacEvent({ sac, ledger: l, to: onMainnet.vault, amount: 8n, muxId: 7n }),
        sacEvent({ sac, ledger: l + 1, to: onTestnet.vault, amount: 9n, muxId: 7n }),
      ];
      await s.accept(events);

      const rows = await db.prisma.payment.findMany({ where: { eventId: { in: events.map((e) => e.id) } } });
      expect(rows.map((p) => [p.network, p.vaultId, p.status, p.customerId])).toEqual([["mainnet", onMainnet.vaultId, "confirmed", onMainnet.customerId]]);
    });
  });

  describe("what the database refuses", () => {
    interface Row {
      tenantId: string;
      vaultId: string;
      assetId: string;
      network?: string;
      customerId?: string | null;
      destinationId?: string | null;
      status?: string;
      amount?: string;
      eventId?: string;
      txHash?: string;
      ledger?: number;
      fromAddress?: string | null;
    }

    /** Inserts a payment by hand, with a raw event behind it, so the constraints are tested without the matcher. */
    async function insertPayment(row: Row): Promise<void> {
      const n = next();
      const eventId = row.eventId ?? eventIdAt(5_000_000 + n);
      const network = row.network ?? "testnet";
      await db.pool.query(
        `INSERT INTO raw_events (network, event_id, ledger, closed_at, tx_hash, contract_id, topics, value)
         VALUES ($1::network, $2, 1, now(), $3, $4, '[]', 'AAAA') ON CONFLICT DO NOTHING`,
        [network, eventId, "ab".repeat(32), contractAddress(1)],
      );
      await db.pool.query(
        `INSERT INTO payments (id, tenant_id, network, event_id, vault_id, destination_id, customer_id, asset_id, amount, tx_hash, ledger, occurred_at, status, from_address)
         VALUES (gen_random_uuid(), $1, $2::network, $3, $4, $5, $6, $7, $8, $9, $11, now(), $10::payment_status, $12)`,
        [
          row.tenantId,
          network,
          eventId,
          row.vaultId,
          row.destinationId ?? null,
          row.customerId ?? null,
          row.assetId,
          row.amount ?? "1",
          row.txHash ?? "ab".repeat(32),
          row.status ?? "unattributed",
          row.ledger ?? 1,
          row.fromAddress ?? null,
        ],
      );
    }

    it("refuses a customer of another tenant, even with the right vault", async () => {
      const w = await world();
      const error = await failure(
        insertPayment({ tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: w.assetId, customerId: w.b.customerId, status: "confirmed" }),
      );
      expect(error?.code).toBe("23503");
      expect(error?.message).toContain("payments_tenant_id_customer_id_fkey");
    });

    it("refuses a vault that belongs to another tenant than the payment", async () => {
      const w = await world();
      const error = await failure(insertPayment({ tenantId: w.a.tenantId, vaultId: w.b.vaultId, assetId: w.assetId }));
      expect(error?.message).toContain("payments_tenant_id_vault_id_fkey");
    });

    it("refuses a destination that is not the customer's, the vault's or the tenant's", async () => {
      const w = await world();
      const other = await db.prisma.customer.create({ data: { tenantId: w.a.tenantId } });
      const wrongCustomer = await failure(
        insertPayment({
          tenantId: w.a.tenantId,
          vaultId: w.a.vaultId,
          assetId: w.assetId,
          destinationId: w.a.destinationId,
          customerId: other.id,
          status: "confirmed",
        }),
      );
      expect(wrongCustomer?.message).toContain("payments_destination_id_tenant_id_vault_id_customer_id_fkey");
      const wrongVault = await failure(
        insertPayment({
          tenantId: w.b.tenantId,
          vaultId: w.b.vaultId,
          assetId: w.assetId,
          destinationId: w.a.destinationId,
          customerId: w.a.customerId,
          status: "confirmed",
        }),
      );
      expect(wrongVault?.code).toBe("23503");
    });

    it("refuses a destination without a customer, so the destination check cannot be skipped", async () => {
      const w = await world();
      const error = await failure(insertPayment({ tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: w.assetId, destinationId: w.a.destinationId }));
      expect(error?.message).toContain("payments_destination_has_customer");
    });

    it("refuses an asset the vault does not hold", async () => {
      const w = await world();
      const stranger = await db.prisma.asset.create({ data: { network: "testnet", sacContractId: contractAddress(next()), code: "NOPE", decimals: 7 } });
      const error = await failure(insertPayment({ tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: stranger.id }));
      expect(error?.message).toContain("payments_vault_id_asset_id_fkey");
    });

    it("refuses a payment on another network than its vault", async () => {
      const w = await world();
      const error = await failure(insertPayment({ tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: w.assetId, network: "mainnet" }));
      expect(error?.message).toContain("payments_vault_id_network_fkey");
    });

    it("refuses a payment without the raw event it came from", async () => {
      const w = await world();
      const error = await failure(
        db.pool.query(
          `INSERT INTO payments (id, tenant_id, network, event_id, vault_id, asset_id, amount, tx_hash, ledger, occurred_at, status)
           VALUES (gen_random_uuid(), $1, 'testnet', $2, $3, $4, 1, $5, 1, now(), 'unattributed')`,
          [w.a.tenantId, eventIdAt(9_999_999), w.a.vaultId, w.assetId, "ab".repeat(32)],
        ),
      );
      expect(error?.message).toContain("payments_network_event_id_fkey");
    });

    it("lets an event become a payment only once", async () => {
      const w = await world();
      const eventId = eventIdAt(6_000_000 + next());
      await insertPayment({ tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: w.assetId, eventId });
      const error = await failure(insertPayment({ tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: w.assetId, eventId }));
      expect(error?.code).toBe("23505");
    });

    it("ties customer presence to the status", async () => {
      const w = await world();
      const confirmedWithout = await failure(insertPayment({ tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: w.assetId, status: "confirmed" }));
      expect(confirmedWithout?.message).toContain("payments_confirmed_has_customer");
      const unattributedWith = await failure(
        insertPayment({ tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: w.assetId, customerId: w.a.customerId, status: "unattributed" }),
      );
      expect(unattributedWith?.message).toContain("payments_unattributed_has_no_customer");
    });

    it("refuses what the chain could not have sent: a hash that is not 32 bytes of hex, a ledger below 1, a sender that is not an address", async () => {
      const w = await world();
      const base = { tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: w.assetId };
      expect((await failure(insertPayment({ ...base, txHash: "zz" })))?.message).toContain("payments_tx_hash_format");
      expect((await failure(insertPayment({ ...base, ledger: 0 })))?.message).toContain("payments_ledger_range");
      expect((await failure(insertPayment({ ...base, fromAddress: "GABC" })))?.message).toContain("payments_from_address_format");
      expect(await failure(insertPayment({ ...base, fromAddress: accountAddress(3) }))).toBeUndefined();
    });

    it("accepts only an amount from 1 to i128::MAX", async () => {
      const w = await world();
      const base = { tenantId: w.a.tenantId, vaultId: w.a.vaultId, assetId: w.assetId };
      for (const amount of ["0", "-5", (MAX_I128 + 1n).toString()]) {
        expect((await failure(insertPayment({ ...base, amount })))?.message, amount).toContain("payments_amount_range");
      }
      expect(await failure(insertPayment({ ...base, amount: MAX_I128.toString() }))).toBeUndefined();
    });

    it("refuses a journal that points at a payment that does not exist, or at another tenant's", async () => {
      const w = await world();
      const ghost = await failure(
        db.pool.query(`INSERT INTO journals (id, tenant_id, kind, payment_id) VALUES (gen_random_uuid(), $1, 'payment', gen_random_uuid())`, [w.a.tenantId]),
      );
      expect(ghost?.code).toBe("23503");

      const s = stream(w);
      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 2n })]);
      const [payment] = await payments({ tenantId: w.a.tenantId });
      const crossTenant = await failure(
        db.pool.query(`INSERT INTO journals (id, tenant_id, kind, payment_id) VALUES (gen_random_uuid(), $1, 'reversal', $2)`, [w.b.tenantId, payment?.id]),
      );
      expect(crossTenant?.message).toContain("journals_tenant_id_payment_id_fkey");
    });

    it("keeps what the chain said: the identity of a payment cannot change and it cannot be deleted", async () => {
      const w = await world();
      const s = stream(w);
      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 2n, muxId: 7n })]);
      const [payment] = await payments({ tenantId: w.a.tenantId });
      const id = payment?.id;

      for (const sql of [
        `UPDATE payments SET amount = 3 WHERE id = $1`,
        `UPDATE payments SET tx_hash = '${"cd".repeat(32)}' WHERE id = $1`,
        `UPDATE payments SET vault_id = '${w.b.vaultId}' WHERE id = $1`,
        `UPDATE payments SET occurred_at = now() - interval '1 day' WHERE id = $1`,
      ]) {
        const error = await failure(db.pool.query(sql, [id]));
        expect(error?.code, sql).toBe("23000");
        expect(error?.message, sql).toContain("cannot be changed");
      }
      const deleted = await failure(db.pool.query(`DELETE FROM payments WHERE id = $1`, [id]));
      expect(deleted?.code).toBe("23000");
      expect(deleted?.message).toContain("cannot be deleted");
      // Journals reference payments: a plain TRUNCATE is refused, and CASCADE would have to empty the append-only journals.
      expect((await failure(db.pool.query(`TRUNCATE payments`)))?.code).toBe("0A000");
      expect((await failure(db.pool.query(`TRUNCATE payments CASCADE`)))?.code).toBe("23000");
    });

    it("leaves status editable for the transitions that P-03 will guard", async () => {
      const w = await world();
      const s = stream(w);
      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 2n, muxId: 7n })]);
      const [payment] = await payments({ tenantId: w.a.tenantId });
      expect(await failure(db.pool.query(`UPDATE payments SET status = 'reversed' WHERE id = $1`, [payment?.id]))).toBeUndefined();
    });
  });
  describe("announcing payments (W-03)", () => {
    it("queues the notification of every payment of a page with the payment, one delivery per subscribed endpoint", async () => {
      const w = await world();
      const epA = await subscribe(w.a.tenantId, ["payment.confirmed", "payment.unattributed"]);
      const onlyConfirmed = await subscribe(w.a.tenantId, ["payment.confirmed"]);
      await subscribe(w.b.tenantId, ["payment.confirmed", "payment.unattributed"]);
      const s = stream(w);
      const l = s.ledger();

      await s.accept([
        sacEvent({ sac: w.sac, ledger: l, to: w.a.vault, amount: 500n, muxId: 7n }), // confirmed
        sacEvent({ sac: w.sac, ledger: l + 1, to: w.a.vault, amount: 120n }), // unattributed
        sacEvent({ sac: w.sac, ledger: l + 2, to: w.a.vault, amount: 3n, muxId: 99n }), // unattributed
      ]);

      const rows = await payments({ tenantId: w.a.tenantId });
      const { events, deliveries } = await outboxOf(w.a.tenantId);
      expect(rows).toHaveLength(3);
      expect(events).toHaveLength(3);
      // Each payment has its own event, of the type its status says, and the event announces that payment.
      expect(events.map((e) => [e.type, e.paymentId]).sort()).toEqual(
        rows.map((p) => [p.status === "confirmed" ? "payment.confirmed" : "payment.unattributed", p.id]).sort(),
      );
      for (const event of events) expect(WebhookEventSchema.parse(event.payload).data).toMatchObject({ id: event.paymentId });
      // The endpoint subscribed to both gets all three; the one subscribed to confirmed gets one.
      expect(deliveries.filter((d) => d.endpointId === epA)).toHaveLength(3);
      expect(deliveries.filter((d) => d.endpointId === onlyConfirmed)).toHaveLength(1);
      expect(deliveries.every((d) => d.status === "pending")).toBe(true);
      // Nothing of tenant A's went to tenant B, whose vault is not the destination.
      expect(await outboxOf(w.b.tenantId)).toEqual({ events: [], deliveries: [] });
    });

    it("tells the log how many events and deliveries the page queued", async () => {
      const w = await world();
      await subscribe(w.a.tenantId, ["payment.confirmed"]);
      await subscribe(w.a.tenantId, ["payment.confirmed"]);
      const s = stream(w);

      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 5n, muxId: 7n })]);

      expect(logs.find((entry) => entry.message === "page matched")?.fields).toMatchObject({ webhookEvents: 1, webhookDeliveries: 2 });
    });

    it("carries the facts of the chain event in the payload: amount, sender, hash, ledger and when it happened", async () => {
      const w = await world();
      await subscribe(w.a.tenantId, ["payment.confirmed"]);
      const s = stream(w);
      const sender = accountAddress(next());
      const event = sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 77n, muxId: 7n, from: sender, closedAt: "2026-12-17T14:03:11Z" });

      await s.accept([event]);

      const [stored] = (await outboxOf(w.a.tenantId)).events;
      const [payment] = await payments({ tenantId: w.a.tenantId });
      expect(payment?.ledger).toBe(event.ledger);
      expect(WebhookEventSchema.parse(stored?.payload).data).toMatchObject({
        status: "confirmed",
        customerId: w.a.customerId,
        destinationId: w.a.destinationId,
        vaultId: w.a.vaultId,
        assetId: w.assetId,
        amount: "77",
        from: sender,
        txHash: payment?.txHash,
        ledger: payment?.ledger,
        eventId: event.id,
        occurredAt: "2026-12-17T14:03:11.000Z",
      });
    });

    it("announces a mint, which has no sender, with from = null", async () => {
      const w = await world();
      await subscribe(w.a.tenantId, ["payment.confirmed"]);
      const s = stream(w);

      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: w.a.vault, amount: 9n, muxId: 7n, kind: "mint" })]);

      const [stored] = (await outboxOf(w.a.tenantId)).events;
      expect(WebhookEventSchema.parse(stored?.payload).data).toMatchObject({ amount: "9", from: null });
    });

    it("queues nothing for an event the matcher ignores", async () => {
      const w = await world();
      await subscribe(w.a.tenantId, ["payment.confirmed", "payment.unattributed"]);
      const s = stream(w);

      await s.accept([sacEvent({ sac: w.sac, ledger: s.ledger(), to: accountAddress(1), amount: 10n })]);

      expect(await outboxOf(w.a.tenantId)).toEqual({ events: [], deliveries: [] });
    });

    it("queues nothing for a disabled endpoint, and nothing is sent to an endpoint created after the page", async () => {
      const w = await world();
      await subscribe(w.a.tenantId, ["payment.confirmed"], "disabled");
      const s = stream(w);
      const l = s.ledger();
      await s.accept([sacEvent({ sac: w.sac, ledger: l, to: w.a.vault, amount: 1n, muxId: 7n })]);
      const late = await subscribe(w.a.tenantId, ["payment.confirmed"]);

      // The same page again, as a restart would send it: not a new payment, so not a new notification.
      await s.accept([sacEvent({ sac: w.sac, ledger: l, to: w.a.vault, amount: 1n, muxId: 7n })], { cursor: eventIdAt(l) });

      const { events, deliveries } = await outboxOf(w.a.tenantId);
      expect(events).toHaveLength(1);
      expect(deliveries.filter((d) => d.endpointId === late)).toEqual([]);
      expect(deliveries).toEqual([]);
    });

    it("writes nothing the second time the same page arrives, nor when a page overlaps the previous one", async () => {
      const w = await world();
      await subscribe(w.a.tenantId, ["payment.confirmed", "payment.unattributed"]);
      const s = stream(w);
      const l = s.ledger();
      const first = sacEvent({ sac: w.sac, ledger: l, to: w.a.vault, amount: 10n, muxId: 7n });
      const second = sacEvent({ sac: w.sac, ledger: l + 1, to: w.a.vault, amount: 20n });
      const third = sacEvent({ sac: w.sac, ledger: l + 2, to: w.a.vault, amount: 30n });
      await s.accept([first, second]);
      const once = await outboxOf(w.a.tenantId);

      await s.accept([first, second], { cursor: second.id });
      expect(await outboxOf(w.a.tenantId)).toEqual(once);

      await s.accept([second, third]);
      const { events, deliveries } = await outboxOf(w.a.tenantId);
      expect(events).toHaveLength(3);
      expect(deliveries).toHaveLength(3);
      expect(events.filter((e) => once.events.some((old) => old.id === e.id))).toEqual(once.events);
    });

    it("creates none of it when the page fails after the payments and their notifications were written", async () => {
      const w = await world();
      await subscribe(w.a.tenantId, ["payment.confirmed", "payment.unattributed"]);
      const matcher = new PaymentMatcher({ network: "testnet", logger });
      let fail = true;
      const flaky: NewEventsHandler = {
        async handle(tx: Prisma.TransactionClient, batch: NewEvents) {
          await matcher.handle(tx, batch);
          // The outbox rows are really there, inside the transaction, when it crashes.
          if (fail) {
            expect(await tx.webhookEvent.count({ where: { tenantId: w.a.tenantId } })).toBe(2);
            throw new Error("crash before commit");
          }
        },
      };
      const s = stream(w, flaky);
      const l = s.ledger();
      const events = [
        sacEvent({ sac: w.sac, ledger: l, to: w.a.vault, amount: 31n, muxId: 7n }),
        sacEvent({ sac: w.sac, ledger: l + 1, to: w.a.vault, amount: 32n }),
      ];

      await expect(s.accept(events)).rejects.toThrow("crash before commit");

      expect(await payments({ tenantId: w.a.tenantId })).toHaveLength(0);
      expect(await outboxOf(w.a.tenantId)).toEqual({ events: [], deliveries: [] });
      expect(await storedCursor(s.streamKey)).toBeUndefined();

      // Retried, the payments are created and announced exactly once.
      fail = false;
      await s.accept(events, { previousCursor: null });
      const { events: sent, deliveries } = await outboxOf(w.a.tenantId);
      expect(sent).toHaveLength(2);
      expect(deliveries).toHaveLength(2);
    });
  });
});
