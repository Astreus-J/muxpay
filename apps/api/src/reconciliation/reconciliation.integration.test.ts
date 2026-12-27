import "reflect-metadata";
import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { RpcUnavailableError, type TokenBalanceLookup } from "@muxpay/stellar";
import { WebhookEventSchema } from "@muxpay/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../app.module.js";
import { createTenantKey } from "../auth/seed.js";
import { configureApp } from "../bootstrap.js";
import { createLogger } from "../common/logging.js";
import { testConfig } from "../common/test-config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import { createTestDatabase, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { MAX_I128 } from "../ledger/amounts.js";
import { postMovement } from "../ledger/movement-posting.js";
import { postPayment } from "../ledger/payment-posting.js";
import { RATE_LIMIT_STORE } from "../rate-limit/rate-limit.js";
import { insertPaymentRow } from "../testing/payment-rows.js";
import { accountAddress, contractAddress, eventIdAt } from "../testing/sac-events.js";
import { READ_TOKEN_BALANCE, type ReadTokenBalance } from "./reconciliation.tokens.js";

/**
 * Reconciling a vault against a fake chain, through the real HTTP application and a real Postgres (P-04): the matched case,
 * the three causes, the lag-aware comparison, the webhook and what is refused.
 */

const PEPPER = "reconciliation-test-pepper-0123456789ab";
const STREAM = "stellar:testnet:sac-events";

let db: TestDatabase;
let app: INestApplication;
let base: string;
let seed = 90_000;
const next = (): number => ++seed;

/** What the node says each vault holds, and what it was asked. */
const chain = {
  balances: new Map<string, { amount: bigint; clawback: boolean } | null>(),
  latestLedger: 1_000,
  failure: undefined as Error | undefined,
  reads: [] as string[],
  read: ((token, holder) => {
    chain.reads.push(`${token}:${holder}`);
    if (chain.failure !== undefined) return Promise.reject(chain.failure);
    const held = chain.balances.get(`${token}:${holder}`) ?? null;
    const lookup: TokenBalanceLookup = {
      balance: held === null ? null : { amount: held.amount, authorized: true, clawback: held.clawback },
      latestLedger: chain.latestLedger,
    };
    return Promise.resolve(lookup);
  }) as ReadTokenBalance,
};

interface Tenant {
  tenantId: string;
  key: string;
  readOnly: string;
}

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  const config = testConfig({ PORT: 0, LOG_LEVEL: "silent", DATABASE_URL: db.url, API_KEY_PEPPER: PEPPER, RECONCILIATION_TOLERANCE_LEDGERS: 5 });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(LOGGER)
    .useValue(createLogger("silent"))
    .overrideProvider(PG_POOL)
    .useValue({ query: vi.fn().mockResolvedValue({}), end: vi.fn() })
    .overrideProvider(REDIS_CLIENT)
    .useValue({ ping: vi.fn().mockResolvedValue("PONG"), quit: vi.fn() })
    .overrideProvider(RATE_LIMIT_STORE)
    .useValue({
      hit: (bucket: string, windowMs: number) => {
        buckets.push(bucket);
        return Promise.resolve({ count: 1, resetMs: windowMs });
      },
    })
    .overrideProvider(READ_TOKEN_BALANCE)
    .useValue(chain.read)
    .compile();
  app = moduleRef.createNestApplication();
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer() as { address(): AddressInfo }).address().port}`;
}, 120_000);

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.drop();
});

async function tenant(name: string): Promise<Tenant> {
  const writer = await createTenantKey(db.prisma, PEPPER, { name, scopes: ["read", "write"] });
  const reader = await createTenantKey(db.prisma, PEPPER, { tenantId: writer.tenantId, scopes: ["read"] });
  return { tenantId: writer.tenantId, key: writer.key, readOnly: reader.key };
}

interface World {
  t: Tenant;
  vaultId: string;
  vaultContract: string;
  assetId: string;
  sac: string;
  customerId: string;
}

/** A verified vault of the tenant, an asset it holds and a customer; `registeredFromLedger` is high so old gap acceptances do not count. */
async function world(t: Tenant, options: { registeredFromLedger?: number } = {}): Promise<World> {
  const n = next();
  const vaultContract = contractAddress(n);
  const sac = contractAddress(n + 1_000_000);
  const vault = await db.prisma.vault.create({
    data: {
      tenantId: t.tenantId,
      network: "testnet",
      contractId: vaultContract,
      wasmHash: fakeWasmHash(n),
      status: "verified",
      registeredFromLedger: options.registeredFromLedger ?? 10_000,
    },
  });
  const asset = await db.prisma.asset.create({ data: { network: "testnet", sacContractId: sac, code: "MUXUSD", issuer: accountAddress(n), decimals: 7 } });
  await db.prisma.vaultAsset.create({ data: { vaultId: vault.id, assetId: asset.id } });
  const customer = await db.prisma.customer.create({ data: { tenantId: t.tenantId } });
  return { t, vaultId: vault.id, vaultContract, assetId: asset.id, sac, customerId: customer.id };
}

/** Books a payment of `amount` into the vault, as the matcher would. */
async function book(w: World, amount: bigint, kind: "confirmed" | "unattributed" = "confirmed"): Promise<void> {
  const customerId = kind === "confirmed" ? w.customerId : null;
  const paymentId = await insertPaymentRow(db.pool, {
    tenantId: w.t.tenantId,
    vaultId: w.vaultId,
    assetId: w.assetId,
    amount: amount.toString(),
    customerId,
    status: kind,
  });
  await db.prisma.$transaction((tx) => postPayment(tx, { tenantId: w.t.tenantId, paymentId, vaultId: w.vaultId, assetId: w.assetId, amount, customerId }));
}

/** Books an outflow of `amount`, as the indexer does for a withdraw. */
async function bookOutflow(w: World, amount: bigint): Promise<void> {
  const eventId = eventIdAt(900 + next() - seed, 0) + "";
  await db.pool.query(
    `INSERT INTO raw_events (network, event_id, ledger, closed_at, tx_hash, contract_id, topics, value) VALUES ('testnet', $1, 1, now(), $2, $3, '[]', 'AAAA')`,
    [eventId, "cd".repeat(32), w.sac],
  );
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO vault_movements (id, tenant_id, network, event_id, vault_id, asset_id, kind, amount, counterparty, tx_hash, ledger, occurred_at)
     VALUES (gen_random_uuid(), $1, 'testnet', $2, $3, $4, 'outflow', $5, $6, $7, 1, now()) RETURNING id`,
    [w.t.tenantId, eventId, w.vaultId, w.assetId, amount.toString(), accountAddress(next()), "cd".repeat(32)],
  );
  await db.prisma.$transaction((tx) => postMovement(tx, { tenantId: w.t.tenantId, movementId: rows[0]!.id, vaultId: w.vaultId, assetId: w.assetId, amount }));
}

/** What the node says the vault holds, and the ledger it says it at. */
function onChain(w: World, amount: bigint | null, options: { clawback?: boolean; ledger?: number } = {}): void {
  chain.balances.set(`${w.sac}:${w.vaultContract}`, amount === null ? null : { amount, clawback: options.clawback ?? false });
  chain.latestLedger = options.ledger ?? 1_000;
}

/** Where the indexer says it has scanned up to. */
async function indexedAt(ledger: number, status: "running" | "gap" = "running"): Promise<void> {
  // A gap row says where it starts and ends and when it was found; a running one says none of that.
  const gap = status === "gap" ? { gapFrom: ledger + 1, gapTo: ledger + 50, gapDetectedAt: new Date() } : { gapFrom: null, gapTo: null, gapDetectedAt: null };
  await db.prisma.chainCursor.upsert({
    where: { streamKey: STREAM },
    create: { streamKey: STREAM, network: "testnet", cursor: eventIdAt(ledger), lastLedger: ledger, status, ...gap },
    update: { cursor: eventIdAt(ledger), lastLedger: ledger, status, ...gap },
  });
}

interface Result {
  status: string;
  onChainBalance: string;
  subledgerBalance: string;
  difference: string;
  indexedLedger: number;
  chainLedger: number;
  lagLedgers: number;
  causes: string[];
  unattributedBalance: string;
  outflows: string;
  webhookQueued: boolean;
  code?: string;
}

async function run(
  w: World,
  input: { vaultId?: string; assetId?: string } = {},
  options: { key?: string; idempotencyKey?: string } = {},
): Promise<{ status: number; body: Result }> {
  const res = await fetch(`${base}/v1/reconciliations`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${options.key ?? w.t.key}`,
      ...(options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey }),
    },
    body: JSON.stringify({ vaultId: w.vaultId, assetId: w.assetId, ...input }),
  });
  return { status: res.status, body: (await res.json()) as Result };
}

/** The rate-limit buckets the API has counted against, in order. */
const buckets: string[] = [];

const eventsOf = (tenantId: string) => db.prisma.webhookEvent.findMany({ where: { tenantId, type: "reconciliation.mismatch" }, orderBy: { id: "asc" } });

describe.skipIf(!shouldRunDatabaseTests)("POST /v1/reconciliations", { tags: ["integration"] }, () => {
  describe("matched", () => {
    it("matches when the chain holds what the books say, and reports the ledgers both were read at", async () => {
      const w = await world(await tenant("matched"));
      await book(w, 700n);
      await book(w, 300n, "unattributed");
      await indexedAt(995);
      onChain(w, 1_000n, { ledger: 995 });
      const { status, body } = await run(w);
      expect(status).toBe(200);
      expect(body).toEqual({
        vaultId: w.vaultId,
        assetId: w.assetId,
        status: "matched",
        onChainBalance: "1000",
        subledgerBalance: "1000",
        difference: "0",
        indexedLedger: 995,
        chainLedger: 995,
        lagLedgers: 0,
        causes: [],
        unattributedBalance: "300",
        outflows: "0",
        webhookQueued: false,
      });
      expect(await eventsOf(w.t.tenantId)).toEqual([]);
    });

    it("matches a vault that never held the token: no entry on chain is a balance of zero", async () => {
      const w = await world(await tenant("never-held"));
      await indexedAt(1_000);
      onChain(w, null);
      expect((await run(w)).body).toMatchObject({ status: "matched", onChainBalance: "0", subledgerBalance: "0", difference: "0" });
    });

    it("matches after an outflow: what left the vault is out of the holdings too", async () => {
      const w = await world(await tenant("outflow"));
      await book(w, 1_000n);
      await bookOutflow(w, 250n);
      await indexedAt(1_000);
      onChain(w, 750n);
      expect((await run(w)).body).toMatchObject({ status: "matched", subledgerBalance: "750", outflows: "250" });
    });

    it("compares amounts of i128 size exactly", async () => {
      const w = await world(await tenant("max"));
      await book(w, MAX_I128);
      await indexedAt(1_000);
      onChain(w, MAX_I128);
      expect((await run(w)).body).toMatchObject({ status: "matched", onChainBalance: MAX_I128.toString(), subledgerBalance: MAX_I128.toString() });
    });
  });

  describe("mismatch and its causes", () => {
    it("blames an unindexed ledger when the indexer is far behind the chain", async () => {
      const w = await world(await tenant("unindexed"));
      await book(w, 1_000n);
      await indexedAt(900);
      onChain(w, 400n, { ledger: 1_000 });
      const { body } = await run(w);
      expect(body).toMatchObject({
        status: "mismatch",
        difference: "-600",
        indexedLedger: 900,
        chainLedger: 1_000,
        lagLedgers: 100,
        causes: ["unindexed_ledger"],
      });
    });

    it("blames unattributed money when the chain holds more than the books and the indexer is level", async () => {
      const w = await world(await tenant("unattributed"));
      await book(w, 1_000n);
      await indexedAt(1_000);
      onChain(w, 1_500n);
      expect((await run(w)).body).toMatchObject({ status: "mismatch", difference: "500", lagLedgers: 0, causes: ["unattributed"] });
    });

    it("blames a clawback when the chain holds less, the indexer is level and the balance can be clawed back", async () => {
      const w = await world(await tenant("clawback"));
      await book(w, 1_000n);
      await indexedAt(1_000);
      onChain(w, 600n, { clawback: true });
      expect((await run(w)).body).toMatchObject({ status: "mismatch", difference: "-400", causes: ["clawback"] });
    });

    it("gives no cause when nothing explains a shortfall", async () => {
      const w = await world(await tenant("unexplained"));
      await book(w, 1_000n);
      await indexedAt(1_000);
      onChain(w, 600n, { clawback: false });
      expect((await run(w)).body).toMatchObject({ status: "mismatch", causes: [] });
    });

    it("blames an unindexed ledger for a stream with a gap, even when the indexer is level with the chain", async () => {
      const w = await world(await tenant("gap"));
      await book(w, 1_000n);
      await indexedAt(1_000, "gap");
      onChain(w, 600n);
      expect((await run(w)).body).toMatchObject({ status: "mismatch", lagLedgers: 0, causes: ["unindexed_ledger"] });
    });

    it("blames an unindexed ledger for ledgers given up after the vault was registered, and not for ones before", async () => {
      await db.pool.query(
        `INSERT INTO gap_acceptances (id, stream_key, network, from_ledger, to_ledger, ledgers_skipped, cursor_before, cursor_after, operator, os_user)
         VALUES (gen_random_uuid(), $1, 'testnet', 400, 500, 100, $2, $3, 'test', 'test')`,
        [STREAM, eventIdAt(399), eventIdAt(499)],
      );
      await indexedAt(1_000);
      const registeredBefore = await world(await tenant("accepted-after"), { registeredFromLedger: 100 });
      await book(registeredBefore, 1_000n);
      onChain(registeredBefore, 600n);
      expect((await run(registeredBefore)).body.causes).toEqual(["unindexed_ledger"]);

      const registeredAfter = await world(await tenant("accepted-before"), { registeredFromLedger: 600 });
      await book(registeredAfter, 1_000n);
      onChain(registeredAfter, 600n);
      expect((await run(registeredAfter)).body.causes).toEqual([]);
    });

    it("treats a stream that never ran as indexed at ledger 0", async () => {
      await db.pool.query("DELETE FROM chain_cursors");
      const w = await world(await tenant("never-ran"));
      onChain(w, 500n, { ledger: 1_000 });
      expect((await run(w)).body).toMatchObject({
        status: "mismatch",
        indexedLedger: 0,
        chainLedger: 1_000,
        lagLedgers: 1_000,
        causes: ["unindexed_ledger", "unattributed"],
      });
    });
  });

  describe("lag", () => {
    it.each([
      [3, "in_flight"],
      [5, "in_flight"],
      [6, "mismatch"],
    ])("a difference with the indexer %i ledgers behind is %s", async (lag, expected) => {
      const w = await world(await tenant(`lag-${lag}`));
      await book(w, 1_000n);
      await indexedAt(1_000 - lag);
      onChain(w, 1_500n, { ledger: 1_000 });
      const { body } = await run(w);
      expect(body).toMatchObject({ status: expected, lagLedgers: lag, indexedLedger: 1_000 - lag, chainLedger: 1_000 });
      expect(body.causes).toContain("unindexed_ledger");
      expect(body.webhookQueued).toBe(expected === "mismatch");
      expect((await eventsOf(w.t.tenantId)).length).toBe(expected === "mismatch" ? 1 : 0);
    });

    it("is matched, not in flight, when the books and the chain agree while the indexer is behind", async () => {
      const w = await world(await tenant("lag-matched"));
      await book(w, 1_000n);
      await indexedAt(998);
      onChain(w, 1_000n);
      expect((await run(w)).body).toMatchObject({ status: "matched", lagLedgers: 2, causes: [] });
    });
  });

  describe("webhook", () => {
    async function endpoint(tenantId: string, events: string[], status: "active" | "disabled" = "active"): Promise<string> {
      return (
        await db.prisma.webhookEndpoint.create({
          data: {
            tenantId,
            url: `https://hooks.example.test/${next()}`,
            events,
            status,
            disabledAt: status === "disabled" ? new Date() : null,
            secretCiphertext: new Uint8Array(40),
            secretKeyId: `k_${"0".repeat(16)}`,
          },
        })
      ).id;
    }

    it("queues reconciliation.mismatch with the result of the run, to the active subscribed endpoints of the tenant only", async () => {
      const w = await world(await tenant("webhook"));
      const other = await tenant("webhook-other");
      const subscribed = await endpoint(w.t.tenantId, ["reconciliation.mismatch"]);
      await endpoint(w.t.tenantId, ["payment.confirmed"]);
      await endpoint(w.t.tenantId, ["reconciliation.mismatch"], "disabled");
      await endpoint(other.tenantId, ["reconciliation.mismatch"]);
      await book(w, 1_000n);
      await indexedAt(1_000);
      onChain(w, 1_500n, { ledger: 1_000 });

      const { body } = await run(w);
      expect(body).toMatchObject({ status: "mismatch", webhookQueued: true });
      const [event] = await eventsOf(w.t.tenantId);
      expect(event).toBeDefined();
      const parsed = WebhookEventSchema.parse(event?.payload);
      expect(parsed).toMatchObject({
        type: "reconciliation.mismatch",
        data: {
          vaultId: w.vaultId,
          assetId: w.assetId,
          onChainBalance: "1500",
          subledgerBalance: "1000",
          difference: "500",
          indexedLedger: 1_000,
          chainLedger: 1_000,
          causes: ["unattributed"],
        },
      });
      expect(event?.paymentId).toBeNull();
      const deliveries = await db.prisma.webhookDelivery.findMany({ where: { eventId: event!.id } });
      expect(deliveries.map((d) => d.endpointId)).toEqual([subscribed]);
      expect(await eventsOf(other.tenantId)).toEqual([]);
    });

    it("announces a mismatch once per chain ledger and difference, and again when either changes", async () => {
      const w = await world(await tenant("webhook-once"));
      await endpoint(w.t.tenantId, ["reconciliation.mismatch"]);
      await book(w, 1_000n);
      await indexedAt(1_000);
      onChain(w, 1_500n, { ledger: 1_000 });

      expect((await run(w)).body.webhookQueued).toBe(true);
      expect((await run(w)).body.webhookQueued).toBe(false);
      expect((await eventsOf(w.t.tenantId)).length).toBe(1);

      onChain(w, 1_500n, { ledger: 1_001 });
      await indexedAt(1_001);
      expect((await run(w)).body.webhookQueued).toBe(true);
      onChain(w, 1_700n, { ledger: 1_001 });
      expect((await run(w)).body.webhookQueued).toBe(true);
      expect((await eventsOf(w.t.tenantId)).length).toBe(3);
    });

    it("announces each asset of a vault on its own, even with the same difference at the same chain ledger", async () => {
      const w = await world(await tenant("webhook-assets"));
      await endpoint(w.t.tenantId, ["reconciliation.mismatch"]);
      const second = await db.prisma.asset.create({
        data: { network: "testnet", sacContractId: contractAddress(next() + 2_000_000), code: "MUXEUR", issuer: accountAddress(next()), decimals: 7 },
      });
      await db.prisma.vaultAsset.create({ data: { vaultId: w.vaultId, assetId: second.id } });
      await indexedAt(1_000);
      onChain(w, 500n, { ledger: 1_000 });
      chain.balances.set(`${second.sacContractId}:${w.vaultContract}`, { amount: 500n, clawback: false });

      expect((await run(w)).body.webhookQueued).toBe(true);
      expect((await run(w, { assetId: second.id })).body.webhookQueued).toBe(true);
      const assetsAnnounced = (await eventsOf(w.t.tenantId)).map((event) => (event.payload as { data: { assetId: string } }).data.assetId).sort();
      expect(assetsAnnounced).toEqual([w.assetId, second.id].sort());
    });

    it("announces a mismatch of i128 size, within the published contract", async () => {
      const w = await world(await tenant("webhook-max"));
      await indexedAt(1_000);
      onChain(w, MAX_I128);
      const { body } = await run(w);
      expect(body).toMatchObject({ status: "mismatch", difference: MAX_I128.toString(), webhookQueued: true });
    });

    it("announces nothing for a match", async () => {
      const w = await world(await tenant("webhook-matched"));
      await endpoint(w.t.tenantId, ["reconciliation.mismatch"]);
      await indexedAt(1_000);
      onChain(w, null);
      await run(w);
      expect(await eventsOf(w.t.tenantId)).toEqual([]);
    });
  });

  describe("what it refuses", () => {
    it("answers 404 for another tenant's vault, an unknown vault and an unknown asset, and does not ask the node", async () => {
      const w = await world(await tenant("refuse-a"));
      const b = await world(await tenant("refuse-b"));
      chain.reads.length = 0;
      expect((await run(w, { vaultId: b.vaultId })).status).toBe(404);
      expect((await run(w, { vaultId: crypto.randomUUID() })).status).toBe(404);
      expect((await run(w, { assetId: crypto.randomUUID() })).status).toBe(404);
      expect(chain.reads).toEqual([]);
    });

    it("answers 422 asset_not_supported for an asset the vault does not hold", async () => {
      const w = await world(await tenant("refuse-asset"));
      const stranger = await world(await tenant("refuse-asset-other"));
      chain.reads.length = 0;
      const { status, body } = await run(w, { assetId: stranger.assetId });
      expect(status).toBe(422);
      expect(body.code).toBe("asset_not_supported");
      expect(chain.reads).toEqual([]);
    });

    it("answers 503 when the node cannot be reached, and queues nothing", async () => {
      const w = await world(await tenant("refuse-node"));
      await book(w, 1_000n);
      await indexedAt(1_000);
      chain.failure = new RpcUnavailableError(4, "network", ["0:https://node.example"]);
      try {
        const { status, body } = await run(w);
        expect(status).toBe(503);
        expect(body.code).toBe("service_unavailable");
        expect(JSON.stringify(body)).not.toContain("node.example");
      } finally {
        chain.failure = undefined;
      }
      expect(await eventsOf(w.t.tenantId)).toEqual([]);
    });

    it.each([
      ["no vault", { vaultId: undefined }],
      ["a vault that is not a uuid", { vaultId: "7" }],
      ["an asset that is not a uuid", { assetId: "usdc" }],
    ])("answers 400 validation_failed for %s", async (_name, patch) => {
      const w = await world(await tenant(`refuse-${_name.replace(/ /g, "-")}`));
      const res = await fetch(`${base}/v1/reconciliations`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${w.t.key}` },
        body: JSON.stringify({ vaultId: w.vaultId, assetId: w.assetId, ...patch }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("validation_failed");
    });

    it("counts every run against the strict per-key limit, since each one asks the node", async () => {
      const w = await world(await tenant("strict-limit"));
      buckets.length = 0;
      expect((await run(w)).status).toBe(200);
      expect(buckets.filter((bucket) => bucket.startsWith("strict:"))).toHaveLength(1);
    });

    it("answers 403 to a key that can only read, and 401 without a key", async () => {
      const w = await world(await tenant("refuse-scope"));
      expect((await run(w, {}, { key: w.t.readOnly })).status).toBe(403);
      const anonymous = await fetch(`${base}/v1/reconciliations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ vaultId: w.vaultId, assetId: w.assetId }),
      });
      expect(anonymous.status).toBe(401);
    });
  });

  describe("Idempotency-Key", () => {
    it("answers a replay with the stored result and does not ask the node again", async () => {
      const w = await world(await tenant("idempotent"));
      await book(w, 1_000n);
      await indexedAt(1_000);
      onChain(w, 1_500n);
      chain.reads.length = 0;
      const first = await run(w, {}, { idempotencyKey: `recon-${next()}` });
      const key = `recon-${next()}`;
      const a = await run(w, {}, { idempotencyKey: key });
      onChain(w, 9_999n);
      const b = await run(w, {}, { idempotencyKey: key });
      expect(first.status).toBe(200);
      expect(b.body).toEqual(a.body);
      expect(chain.reads.length).toBe(2);
    });
  });
});
