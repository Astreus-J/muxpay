import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTenantKey } from "../auth/seed.js";
import { createTestDatabase, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { MAX_I128 } from "../ledger/amounts.js";
import { customerBalance } from "../ledger/balances.js";
import { postPayment } from "../ledger/payment-posting.js";
import { insertPaymentRow } from "../testing/payment-rows.js";
import { createTestApp, type TestApp } from "../testing/test-app.js";

let db: TestDatabase;
let api: TestApp;
const PEPPER = "http-test-pepper-0123456789abcdef0123";
let seed = 20_000;
const next = (): number => ++seed;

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
  balances: { assetId: string; amount: string }[];
  [key: string]: unknown;
}
const json = async (res: Response): Promise<Body> => (await res.json()) as Body;
const get = async (path: string, key: string): Promise<{ status: number; body: Body }> => {
  const res = await api.call(path, { key });
  return { status: res.status, body: await json(res) };
};
const ids = (body: Body): unknown[] => body.data.map((row) => row["id"]);

interface Tenant {
  key: string;
  tenantId: string;
  vaultId: string;
  otherVaultId: string;
  assetId: string;
  otherAssetId: string;
  customerId: string;
  otherCustomerId: string;
}

async function tenant(name: string): Promise<Tenant> {
  const seeded = await api.tenantKey(name);
  const tenantId = seeded.tenantId;
  const vault = async (): Promise<string> => {
    const n = next();
    const row = await db.prisma.vault.create({
      data: { tenantId, network: "testnet", contractId: fakeStrkey("C", n), wasmHash: fakeWasmHash(n), status: "verified" },
    });
    return row.id;
  };
  const asset = async (): Promise<string> =>
    (await db.prisma.asset.create({ data: { network: "testnet", sacContractId: fakeStrkey("C", next()), code: "MUXUSD", decimals: 7 } })).id;
  return {
    key: seeded.key,
    tenantId,
    vaultId: await vault(),
    otherVaultId: await vault(),
    assetId: await asset(),
    otherAssetId: await asset(),
    customerId: (await db.prisma.customer.create({ data: { tenantId } })).id,
    otherCustomerId: (await db.prisma.customer.create({ data: { tenantId } })).id,
  };
}

interface PaymentSpec {
  vaultId?: string;
  assetId?: string;
  customerId?: string | null;
  amount?: bigint;
  occurredAt?: Date;
  status?: "confirmed" | "unattributed" | "reversed";
  destinationId?: string;
  fromAddress?: string;
}

/** A payment as the indexer leaves it: the row and its ledger posting. */
async function pay(t: Tenant, spec: PaymentSpec = {}): Promise<string> {
  const vaultId = spec.vaultId ?? t.vaultId;
  const assetId = spec.assetId ?? t.assetId;
  const customerId = spec.customerId === undefined ? t.customerId : spec.customerId;
  const amount = spec.amount ?? 100n;
  const id = await insertPaymentRow(db.pool, {
    tenantId: t.tenantId,
    vaultId,
    assetId,
    customerId,
    amount: amount.toString(),
    ...(spec.occurredAt === undefined ? {} : { occurredAt: spec.occurredAt }),
    ...(spec.status === undefined ? {} : { status: spec.status }),
    ...(spec.destinationId === undefined ? {} : { destinationId: spec.destinationId }),
    ...(spec.fromAddress === undefined ? {} : { fromAddress: spec.fromAddress }),
  });
  await db.prisma.$transaction((tx) => postPayment(tx, { tenantId: t.tenantId, paymentId: id, vaultId, assetId, amount, customerId }));
  return id;
}

describe.skipIf(!shouldRunDatabaseTests)("payments API", { tags: ["integration"] }, () => {
  describe("read one", () => {
    it("returns the payment with its chain evidence and the amount as a string", async () => {
      const t = await tenant("read-one");
      const id = await pay(t, { amount: MAX_I128, occurredAt: new Date("2026-12-20T14:03:11Z") });
      const { status, body } = await get(`/v1/payments/${id}`, t.key);

      expect(status).toBe(200);
      expect(body).toEqual({
        id,
        status: "confirmed",
        customerId: t.customerId,
        destinationId: null,
        vaultId: t.vaultId,
        assetId: t.assetId,
        amount: MAX_I128.toString(),
        from: null,
        txHash: "ab".repeat(32),
        ledger: 1,
        eventId: expect.stringMatching(/^\d{19}-\d{10}$/) as string,
        occurredAt: "2026-12-20T14:03:11.000Z",
      });
    });

    it("returns the destination the money was sent to and the sender", async () => {
      const t = await tenant("read-destination");
      const destination = await db.prisma.destination.create({
        data: { tenantId: t.tenantId, customerId: t.customerId, vaultId: t.vaultId, muxId: "7", wAddress: fakeStrkey("W", next()) },
      });
      const sender = "GB5FCYPSK4ET44OVBXLJHWFW5LNG3ZLPUFSJTJBCGIM43JIU4RGYRLCH";
      const id = await pay(t, { destinationId: destination.id, fromAddress: sender });
      const { body } = await get(`/v1/payments/${id}`, t.key);
      expect(body).toMatchObject({ destinationId: destination.id, from: sender, customerId: t.customerId });
    });

    it("shows an unattributed payment with status unattributed and no customer", async () => {
      const t = await tenant("read-unattributed");
      const id = await pay(t, { customerId: null });
      const { body } = await get(`/v1/payments/${id}`, t.key);
      expect(body).toMatchObject({ status: "unattributed", customerId: null, destinationId: null });
    });

    it("answers 404 for another tenant's payment, exactly as for one that does not exist", async () => {
      const [a, b] = [await tenant("read-a"), await tenant("read-b")];
      const id = await pay(a);
      const foreign = await get(`/v1/payments/${id}`, b.key);
      const missing = await get("/v1/payments/0192f1c0-7b1a-7000-8000-00000000dead", b.key);
      expect(foreign.status).toBe(404);
      expect(foreign.body).toMatchObject({ code: "not_found" });
      expect({ ...foreign.body, requestId: undefined }).toEqual({ ...missing.body, requestId: undefined });
    });

    it("answers 400 for an id that is not a UUID, and 401 without a key", async () => {
      const t = await tenant("read-bad");
      expect((await get("/v1/payments/not-a-uuid", t.key)).status).toBe(400);
      expect((await api.call("/v1/payments")).status).toBe(401);
    });

    it("works with a read-only key", async () => {
      const t = await tenant("read-only-owner");
      const id = await pay(t);
      const readOnly = await createTenantKey(api.prisma, PEPPER, { tenantId: t.tenantId, scopes: ["read"] });
      expect((await get(`/v1/payments/${id}`, readOnly.key)).status).toBe(200);
      expect((await get(`/v1/customers/${t.customerId}/balances`, readOnly.key)).status).toBe(200);
    });
  });

  describe("list and filters", () => {
    it("filters by status, customer, asset, vault and date range, alone and together", async () => {
      const t = await tenant("filters");
      const day = (d: number) => new Date(`2026-11-${String(d).padStart(2, "0")}T12:00:00Z`);
      const confirmed = await pay(t, { occurredAt: day(1) });
      const unattributed = await pay(t, { customerId: null, occurredAt: day(2) });
      const otherCustomer = await pay(t, { customerId: t.otherCustomerId, occurredAt: day(3) });
      const otherAsset = await pay(t, { assetId: t.otherAssetId, occurredAt: day(4) });
      const otherVault = await pay(t, { vaultId: t.otherVaultId, occurredAt: day(5) });
      const reversed = await pay(t, { occurredAt: day(6) });
      await db.pool.query(`UPDATE payments SET status = 'reversed' WHERE id = $1`, [reversed]);

      const list = async (query: string): Promise<unknown[]> => {
        const { status, body } = await get(`/v1/payments?${query}`, t.key);
        expect(status, query).toBe(200);
        return ids(body);
      };
      expect(await list("")).toEqual([confirmed, unattributed, otherCustomer, otherAsset, otherVault, reversed]);
      expect(await list("status=unattributed")).toEqual([unattributed]);
      expect(await list("status=reversed")).toEqual([reversed]);
      expect(await list(`customerId=${t.otherCustomerId}`)).toEqual([otherCustomer]);
      expect(await list(`assetId=${t.otherAssetId}`)).toEqual([otherAsset]);
      expect(await list(`vaultId=${t.otherVaultId}`)).toEqual([otherVault]);
      expect(await list(`customerId=${t.customerId}&status=confirmed&assetId=${t.assetId}&vaultId=${t.vaultId}`)).toEqual([confirmed]);
      // `from` is inclusive and `to` exclusive.
      expect(await list(`from=${day(2).toISOString()}&to=${day(4).toISOString()}`)).toEqual([unattributed, otherCustomer]);
      expect(await list(`from=${day(5).toISOString()}`)).toEqual([otherVault, reversed]);
      expect(await list(`to=${day(2).toISOString()}`)).toEqual([confirmed]);
      expect(await list(`status=unattributed&from=${day(3).toISOString()}`)).toEqual([]);
    });

    it("accepts a time bound with an offset", async () => {
      const t = await tenant("offset");
      const id = await pay(t, { occurredAt: new Date("2026-12-01T12:00:00Z") });
      const { body } = await get(
        `/v1/payments?from=${encodeURIComponent("2026-12-01T09:00:00-03:00")}&to=${encodeURIComponent("2026-12-01T09:00:01-03:00")}`,
        t.key,
      );
      expect(ids(body)).toEqual([id]);
    });

    it("pages in creation order with an opaque cursor, without gaps or repeats, and the filters survive the pages", async () => {
      const t = await tenant("paging");
      const made: string[] = [];
      for (let i = 0; i < 5; i++) made.push(await pay(t, { customerId: i % 2 === 0 ? t.customerId : null }));

      const seen: unknown[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const query: string = `limit=2${cursor === null ? "" : `&cursor=${cursor}`}`;
        const { body } = await get(`/v1/payments?${query}`, t.key);
        expect(body.data.length).toBeLessThanOrEqual(2);
        seen.push(...ids(body));
        cursor = body.nextCursor;
        pages++;
      } while (cursor !== null);
      expect(seen).toEqual(made);
      expect(pages).toBe(3);

      const first = await get("/v1/payments?limit=1&status=confirmed", t.key);
      expect(ids(first.body)).toEqual([made[0]]);
      const second = await get(`/v1/payments?limit=1&status=confirmed&cursor=${first.body.nextCursor}`, t.key);
      expect(ids(second.body)).toEqual([made[2]]);
    });

    it.each([
      ["a status that does not exist", "status=paid"],
      ["a customerId that is not a UUID", "customerId=1"],
      ["an assetId that is not a UUID", "assetId=x"],
      ["a vaultId that is not a UUID", "vaultId=x"],
      ["a date that is not a date", "from=yesterday"],
      ["a date without a time", "to=2026-12-01"],
      ["from after to", "from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z"],
      ["from equal to to", "from=2026-12-01T00:00:00Z&to=2026-12-01T00:00:00Z"],
      ["a limit of 0", "limit=0"],
      ["a limit over 100", "limit=101"],
      ["a cursor that is not one", "cursor=garbage"],
    ])("rejects %s with validation_failed or bad_request", async (_label, query) => {
      const t = await tenant("invalid");
      const { status, body } = await get(`/v1/payments?${query}`, t.key);
      expect(status).toBe(400);
      expect(["validation_failed", "bad_request"]).toContain(body["code"]);
    });
  });

  describe("tenant isolation", () => {
    it("never lists another tenant's payments, with or without their ids in the filters", async () => {
      const [a, b] = [await tenant("iso-a"), await tenant("iso-b")];
      const mine = await pay(a);
      const theirs = await pay(b);

      expect(ids((await get("/v1/payments", a.key)).body)).toEqual([mine]);
      expect(ids((await get("/v1/payments", b.key)).body)).toEqual([theirs]);
      for (const query of [`customerId=${a.customerId}`, `vaultId=${a.vaultId}`, `assetId=${a.assetId}`, `status=confirmed`]) {
        const asB = ids((await get(`/v1/payments?${query}`, b.key)).body);
        expect(asB, query).not.toContain(mine);
      }
      expect(ids((await get(`/v1/payments?customerId=${a.customerId}`, b.key)).body)).toEqual([]);
    });
  });

  describe("customer balances", () => {
    it("equals the sum of the customer's confirmed payments, per asset, as strings", async () => {
      const t = await tenant("balances");
      await pay(t, { amount: 100n });
      await pay(t, { amount: 250n });
      await pay(t, { amount: 7n, assetId: t.otherAssetId });
      await pay(t, { amount: 999n, customerId: null }); // unattributed: nobody's balance
      await pay(t, { amount: 40n, customerId: t.otherCustomerId }); // another customer's

      const { status, body } = await get(`/v1/customers/${t.customerId}/balances`, t.key);
      expect(status).toBe(200);
      expect(body["customerId"]).toBe(t.customerId);
      const byAsset = Object.fromEntries(body.balances.map((b) => [b.assetId, b.amount]));
      expect(byAsset).toEqual({ [t.assetId]: "350", [t.otherAssetId]: "7" });
      expect(BigInt(byAsset[t.assetId] ?? "0")).toBe(await customerBalance(db.prisma, t.tenantId, t.customerId, t.assetId));
    });

    it("keeps an amount above 2^53 exact", async () => {
      const t = await tenant("balances-big");
      await pay(t, { amount: MAX_I128 });
      const { body } = await get(`/v1/customers/${t.customerId}/balances`, t.key);
      expect(body.balances).toEqual([{ assetId: t.assetId, amount: MAX_I128.toString() }]);
    });

    it("answers an empty list for a customer that was never paid", async () => {
      const t = await tenant("balances-none");
      const { status, body } = await get(`/v1/customers/${t.customerId}/balances`, t.key);
      expect(status).toBe(200);
      expect(body.balances).toEqual([]);
    });

    it("answers 404 for another tenant's customer and for one that does not exist, and 400 for a bad id", async () => {
      const [a, b] = [await tenant("bal-a"), await tenant("bal-b")];
      await pay(a);
      const foreign = await get(`/v1/customers/${a.customerId}/balances`, b.key);
      const missing = await get("/v1/customers/0192f1c0-7b1a-7000-8000-00000000dead/balances", b.key);
      expect(foreign.status).toBe(404);
      expect({ ...foreign.body, requestId: undefined }).toEqual({ ...missing.body, requestId: undefined });
      expect((await get("/v1/customers/nope/balances", b.key)).status).toBe(400);
    });
  });
  describe("postings of one payment (D-05)", () => {
    interface PostingsBody {
      paymentId: string;
      journals: {
        id: string;
        kind: string;
        createdAt: string;
        postings: { id: string; account: { id: string; type: string; vaultId: string | null; customerId: string | null }; assetId: string; amount: string }[];
      }[];
    }
    const postings = async (path: string, key: string): Promise<{ status: number; body: PostingsBody & Body }> => {
      const res = await api.call(path, { key });
      return { status: res.status, body: (await res.json()) as PostingsBody & Body };
    };
    const sum = (amounts: string[]): bigint => amounts.reduce((total, value) => total + BigInt(value), 0n);

    it("returns the journal that books a payment: the vault's holdings debited, the customer credited, adding up to zero", async () => {
      const t = await tenant("postings-one");
      const id = await pay(t, { amount: 250n });
      const { status, body } = await postings(`/v1/payments/${id}/postings`, t.key);

      expect(status).toBe(200);
      expect(body.paymentId).toBe(id);
      expect(body.journals).toHaveLength(1);
      const [journal] = body.journals;
      expect(journal?.kind).toBe("payment");
      const rows = journal?.postings ?? [];
      expect(rows.map((row) => [row.account.type, row.amount]).sort()).toEqual([
        ["customer", "-250"],
        ["vault_holdings", "250"],
      ]);
      expect(rows.find((row) => row.account.type === "customer")?.account).toMatchObject({ customerId: t.customerId, vaultId: null });
      expect(rows.find((row) => row.account.type === "vault_holdings")?.account).toMatchObject({ vaultId: t.vaultId, customerId: null });
      expect(rows.every((row) => row.assetId === t.assetId && /^[0-9]+$/.test(row.id))).toBe(true);
      expect(sum(rows.map((row) => row.amount))).toBe(0n);
    });

    it("books an unattributed payment against the unattributed pool", async () => {
      const t = await tenant("postings-unattributed");
      const id = await pay(t, { customerId: null, amount: 40n, status: "unattributed" });
      const { body } = await postings(`/v1/payments/${id}/postings`, t.key);
      expect(body.journals[0]?.postings.map((row) => row.account.type).sort()).toEqual(["unattributed", "vault_holdings"]);
    });

    it("keeps an amount above 2^53 exact, as a string", async () => {
      const t = await tenant("postings-big");
      const id = await pay(t, { amount: MAX_I128 });
      const { body } = await postings(`/v1/payments/${id}/postings`, t.key);
      expect(body.journals[0]?.postings.map((row) => row.amount).sort()).toEqual([`-${MAX_I128}`, MAX_I128.toString()].sort());
    });

    it("adds the reversal's journal after the payment's, oldest first, and each journal still adds up to zero", async () => {
      const t = await tenant("postings-reversed");
      const id = await pay(t, { amount: 90n });
      const admin = await createTenantKey(db.prisma, PEPPER, { tenantId: t.tenantId, scopes: ["read", "write", "admin"] });
      const reversal = await api.call(`/v1/payments/${id}/reversal`, { method: "POST", key: admin.key, body: { reason: "refund asked" } });
      expect(reversal.status).toBe(200);

      const { body } = await postings(`/v1/payments/${id}/postings`, t.key);
      expect(body.journals.map((journal) => journal.kind)).toEqual(["payment", "reversal"]);
      for (const journal of body.journals) expect(sum(journal.postings.map((row) => row.amount))).toBe(0n);
      expect(body.journals[1]?.postings.map((row) => row.account.type).sort()).toEqual(["customer", "reversal_payable"]);
      expect(body.journals[0]!.createdAt <= body.journals[1]!.createdAt).toBe(true);
    });

    it("answers 404 for another tenant's payment, the same as for one that does not exist, and 400 for a bad id", async () => {
      const [a, b] = [await tenant("postings-a"), await tenant("postings-b")];
      const id = await pay(a);
      const foreign = await postings(`/v1/payments/${id}/postings`, b.key);
      const missing = await postings("/v1/payments/0192f1c0-7b1a-7000-8000-00000000dead/postings", b.key);
      expect(foreign.status).toBe(404);
      expect({ ...foreign.body, requestId: undefined }).toEqual({ ...missing.body, requestId: undefined });
      expect((await postings("/v1/payments/nope/postings", b.key)).status).toBe(400);
    });

    it("needs a key", async () => {
      const t = await tenant("postings-nokey");
      const id = await pay(t);
      expect((await api.call(`/v1/payments/${id}/postings`)).status).toBe(401);
    });
  });
});
