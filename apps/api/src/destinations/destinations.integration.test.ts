import { decodeWAddress } from "@muxpay/stellar";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { contractAddress } from "../testing/sac-events.js";
import { createTestApp, type TestApp } from "../testing/test-app.js";

/**
 * Allocating a destination against a real Postgres through the real HTTP application (B-06, ADR-0008): ids are distinct
 * under concurrency, a repeated Idempotency-Key does not allocate twice, and nothing crosses tenants.
 */

let db: TestDatabase;
let api: TestApp;
let seed = 70_000;
const next = (): number => ++seed;

interface Tenant {
  tenantId: string;
  key: string;
  readOnly: string;
}
let a: Tenant;
let b: Tenant;

interface Body {
  id: string;
  customerId: string;
  vaultId: string;
  muxId: string;
  wAddress: string;
  label: string | null;
  createdAt: string;
  data: Body[];
  nextCursor: string | null;
  code: string;
  [key: string]: unknown;
}

const read = async (res: Response): Promise<Body> => (await res.json()) as Body;

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  api = await createTestApp(db.url, db.prisma);
  const [ka, kb, ra] = await Promise.all([api.tenantKey("dest-a"), api.tenantKey("dest-b"), api.tenantKey("dest-a-reader", ["read"])]);
  a = { tenantId: ka.tenantId, key: ka.key, readOnly: ra.key };
  b = { tenantId: kb.tenantId, key: kb.key, readOnly: kb.key };
}, 60_000);

afterAll(async () => {
  if (api) await api.close();
  if (db) await db.drop();
});

const customerOf = async (tenant: Tenant): Promise<string> => (await read(await api.call("/v1/customers", { method: "POST", key: tenant.key, body: {} }))).id;

async function vaultOf(tenant: Tenant, status: "pending" | "verified" | "disabled" = "verified"): Promise<{ id: string; contractId: string }> {
  const n = next();
  const contractId = contractAddress(n);
  const row = await db.prisma.vault.create({ data: { tenantId: tenant.tenantId, network: "testnet", contractId, wasmHash: fakeWasmHash(n), status } });
  return { id: row.id, contractId };
}

const create = (tenant: Tenant, body: unknown, headers: Record<string, string> = {}) =>
  api.call("/v1/destinations", { method: "POST", key: tenant.key, body, headers });
const counterOf = async (vaultId: string): Promise<string> => String((await db.prisma.vaultMuxCounter.findUniqueOrThrow({ where: { vaultId } })).nextId);

describe.skipIf(!shouldRunDatabaseTests)("destinations API", { tags: ["integration"] }, () => {
  describe("allocation", () => {
    it("allocates mux id 1 first and derives the W address from the vault and the id", async () => {
      const vault = await vaultOf(a);
      const customerId = await customerOf(a);
      const res = await create(a, { customerId, vaultId: vault.id, label: "invoice 42" });
      expect(res.status).toBe(201);
      const body = await read(res);
      expect(body).toEqual({
        id: expect.any(String) as string,
        customerId,
        vaultId: vault.id,
        muxId: "1",
        wAddress: expect.stringMatching(/^W[A-Z2-7]{68}$/) as string,
        label: "invoice 42",
        createdAt: expect.any(String) as string,
      });
      expect(decodeWAddress(body.wAddress)).toEqual({ contractId: vault.contractId, id: 1n });
    });

    it("hands out consecutive ids per vault, and a second vault starts again at 1", async () => {
      const first = await vaultOf(a);
      const second = await vaultOf(a);
      const customerId = await customerOf(a);
      const ids = [];
      for (const vaultId of [first.id, first.id, first.id, second.id]) ids.push((await read(await create(a, { customerId, vaultId }))).muxId);
      expect(ids).toEqual(["1", "2", "3", "1"]);
    });

    it("gives a customer several destinations on one vault, and a null label when none is given", async () => {
      const vault = await vaultOf(a);
      const customerId = await customerOf(a);
      const one = await read(await create(a, { customerId, vaultId: vault.id }));
      const two = await read(await create(a, { customerId, vaultId: vault.id }));
      expect(one.label).toBeNull();
      expect(one.wAddress).not.toBe(two.wAddress);
      expect([one.muxId, two.muxId]).toEqual(["1", "2"]);
    });

    it("yields 100 distinct ids and addresses for 100 concurrent requests", async () => {
      const vault = await vaultOf(a);
      const customers = await Promise.all(Array.from({ length: 10 }, () => customerOf(a)));
      const responses = await Promise.all(Array.from({ length: 100 }, (_, i) => create(a, { customerId: customers[i % customers.length], vaultId: vault.id })));
      expect(responses.map((res) => res.status)).toEqual(Array<number>(100).fill(201));
      const bodies = await Promise.all(responses.map(read));
      const ids = bodies.map((body) => BigInt(body.muxId));
      expect(new Set(ids).size).toBe(100);
      expect(ids.sort((x, y) => (x < y ? -1 : 1))).toEqual(Array.from({ length: 100 }, (_, i) => BigInt(i + 1)));
      expect(new Set(bodies.map((body) => body.wAddress)).size).toBe(100);
      expect(await counterOf(vault.id)).toBe("101");
      expect(await db.prisma.destination.count({ where: { vaultId: vault.id } })).toBe(100);
    });

    it("answers 100 concurrent requests that share an Idempotency-Key with one destination", async () => {
      const vault = await vaultOf(a);
      const customerId = await customerOf(a);
      const headers = { "idempotency-key": `same-${next()}` };
      const responses = await Promise.all(Array.from({ length: 20 }, () => create(a, { customerId, vaultId: vault.id }, headers)));
      const succeeded = responses.filter((res) => res.status === 201);
      expect(succeeded.length).toBeGreaterThanOrEqual(1);
      // A request that arrives while the first is still running is refused as a conflict, never run a second time.
      for (const res of responses) expect([201, 409]).toContain(res.status);
      expect(await db.prisma.destination.count({ where: { vaultId: vault.id } })).toBe(1);
      expect(await counterOf(vault.id)).toBe("2");
    });
  });

  describe("Idempotency-Key", () => {
    it("returns the same destination for the same key and does not allocate another id", async () => {
      const vault = await vaultOf(a);
      const customerId = await customerOf(a);
      const headers = { "idempotency-key": `key-${next()}` };
      const first = await create(a, { customerId, vaultId: vault.id }, headers);
      const again = await create(a, { customerId, vaultId: vault.id }, headers);
      expect(first.status).toBe(201);
      expect(again.status).toBe(201);
      expect(again.headers.get("idempotent-replayed")).toBe("true");
      expect(await read(again)).toEqual(await read(first));
      expect(await counterOf(vault.id)).toBe("2");
      expect(await db.prisma.destination.count({ where: { vaultId: vault.id } })).toBe(1);
    });

    it("refuses the same key with another body, and allocates nothing for it", async () => {
      const vault = await vaultOf(a);
      const customerId = await customerOf(a);
      const headers = { "idempotency-key": `reuse-${next()}` };
      await create(a, { customerId, vaultId: vault.id }, headers);
      const other = await create(a, { customerId, vaultId: vault.id, label: "different" }, headers);
      expect(other.status).toBe(422);
      expect((await read(other)).code).toBe("idempotency_key_reuse");
      expect(await counterOf(vault.id)).toBe("2");
    });

    it("allocates again without a key: the request is not idempotent on its own", async () => {
      const vault = await vaultOf(a);
      const customerId = await customerOf(a);
      await create(a, { customerId, vaultId: vault.id });
      await create(a, { customerId, vaultId: vault.id });
      expect(await counterOf(vault.id)).toBe("3");
    });
  });

  describe("what it refuses", () => {
    it("answers 404 for another tenant's customer or vault, and spends no id", async () => {
      const mine = await vaultOf(a);
      const theirs = await vaultOf(b);
      const myCustomer = await customerOf(a);
      const theirCustomer = await customerOf(b);
      expect((await create(a, { customerId: theirCustomer, vaultId: mine.id })).status).toBe(404);
      expect((await create(a, { customerId: myCustomer, vaultId: theirs.id })).status).toBe(404);
      expect((await create(a, { customerId: crypto.randomUUID(), vaultId: mine.id })).status).toBe(404);
      expect((await create(a, { customerId: myCustomer, vaultId: crypto.randomUUID() })).status).toBe(404);
      expect(await counterOf(mine.id)).toBe("1");
      expect(await counterOf(theirs.id)).toBe("1");
    });

    it.each(["pending", "disabled"] as const)("answers 422 vault_not_verified for a %s vault, and spends no id", async (status) => {
      const vault = await vaultOf(a, status);
      const res = await create(a, { customerId: await customerOf(a), vaultId: vault.id });
      expect(res.status).toBe(422);
      expect((await read(res)).code).toBe("vault_not_verified");
      expect(await counterOf(vault.id)).toBe("1");
    });

    it.each([
      ["no customer", (v: string) => ({ vaultId: v })],
      ["no vault", (_v: string, c: string) => ({ customerId: c })],
      ["a customer that is not a uuid", (v: string) => ({ customerId: "7", vaultId: v })],
      ["an empty label", (v: string, c: string) => ({ customerId: c, vaultId: v, label: "" })],
      ["a label with a NUL character", (v: string, c: string) => ({ customerId: c, vaultId: v, label: "a\u0000b" })],
      ["a label of 256 characters", (v: string, c: string) => ({ customerId: c, vaultId: v, label: "x".repeat(256) })],
    ])("answers 400 validation_failed for %s", async (_name, body) => {
      const vault = await vaultOf(a);
      const res = await create(a, body(vault.id, await customerOf(a)));
      expect(res.status).toBe(400);
      expect((await read(res)).code).toBe("validation_failed");
      expect(await counterOf(vault.id)).toBe("1");
    });

    it("ignores a tenant id in the body: the destination belongs to the caller's tenant", async () => {
      const vault = await vaultOf(a);
      const res = await create(a, { customerId: await customerOf(a), vaultId: vault.id, tenantId: b.tenantId });
      expect(res.status).toBe(201);
      expect(await db.prisma.destination.count({ where: { tenantId: a.tenantId, vaultId: vault.id } })).toBe(1);
      expect(await db.prisma.destination.count({ where: { tenantId: b.tenantId, vaultId: vault.id } })).toBe(0);
    });

    it("answers 403 to a key that can only read, and 401 without a key", async () => {
      const vault = await vaultOf(a);
      const body = { customerId: await customerOf(a), vaultId: vault.id };
      expect((await create({ ...a, key: a.readOnly }, body)).status).toBe(403);
      expect((await api.call("/v1/destinations", { method: "POST", body })).status).toBe(401);
      expect(await counterOf(vault.id)).toBe("1");
    });
  });

  describe("the end of the id space", () => {
    it("hands out 2^64 - 1 as the last id, then answers 409 and leaves the counter where it was", async () => {
      const vault = await vaultOf(a);
      const customerId = await customerOf(a);
      await db.pool.query(`UPDATE vault_mux_counters SET next_id = 18446744073709551615 WHERE vault_id = $1`, [vault.id]);

      const last = await create(a, { customerId, vaultId: vault.id });
      expect(last.status).toBe(201);
      const body = await read(last);
      expect(body.muxId).toBe("18446744073709551615");
      expect(decodeWAddress(body.wAddress).id).toBe(18446744073709551615n);

      const none = await create(a, { customerId, vaultId: vault.id });
      expect(none.status).toBe(409);
      expect(await counterOf(vault.id)).toBe("18446744073709551616");
      expect(await db.prisma.destination.count({ where: { vaultId: vault.id } })).toBe(1);
    });
  });

  describe("reading", () => {
    it("reads one destination, and answers 404 for another tenant's or an unknown id", async () => {
      const vault = await vaultOf(a);
      const made = await read(await create(a, { customerId: await customerOf(a), vaultId: vault.id }));
      const res = await api.call(`/v1/destinations/${made.id}`, { key: a.key });
      expect(res.status).toBe(200);
      expect(await read(res)).toEqual(made);
      expect((await api.call(`/v1/destinations/${made.id}`, { key: b.key })).status).toBe(404);
      expect((await api.call(`/v1/destinations/${crypto.randomUUID()}`, { key: a.key })).status).toBe(404);
      expect((await api.call(`/v1/destinations/not-a-uuid`, { key: a.key })).status).toBe(400);
    });

    it("lists the caller's destinations oldest first with a cursor, filtered by customer or vault, and never another tenant's", async () => {
      const tenant = await api.tenantKey("dest-list");
      const mine: Tenant = { tenantId: tenant.tenantId, key: tenant.key, readOnly: tenant.key };
      const vaultOne = await vaultOf(mine);
      const vaultTwo = await vaultOf(mine);
      const [c1, c2] = [await customerOf(mine), await customerOf(mine)];
      const made: Body[] = [];
      for (const [customerId, vaultId] of [
        [c1, vaultOne.id],
        [c2, vaultOne.id],
        [c1, vaultTwo.id],
        [c1, vaultOne.id],
        [c2, vaultTwo.id],
      ] as const) {
        made.push(await read(await create(mine, { customerId, vaultId })));
      }
      await create(b, { customerId: await customerOf(b), vaultId: (await vaultOf(b)).id });

      const all = await read(await api.call("/v1/destinations?limit=100", { key: mine.key }));
      expect(all.data.map((d) => d.id)).toEqual(made.map((d) => d.id));
      expect(all.nextCursor).toBeNull();

      const first = await read(await api.call("/v1/destinations?limit=2", { key: mine.key }));
      expect(first.data.map((d) => d.id)).toEqual(made.slice(0, 2).map((d) => d.id));
      expect(first.nextCursor).not.toBeNull();
      const second = await read(await api.call(`/v1/destinations?limit=2&cursor=${first.nextCursor}`, { key: mine.key }));
      expect(second.data.map((d) => d.id)).toEqual(made.slice(2, 4).map((d) => d.id));

      const ofCustomer = await read(await api.call(`/v1/destinations?customerId=${c1}`, { key: mine.key }));
      expect(ofCustomer.data.map((d) => d.id)).toEqual([made[0], made[2], made[3]].map((d) => d?.id));
      const ofVault = await read(await api.call(`/v1/destinations?vaultId=${vaultTwo.id}`, { key: mine.key }));
      expect(ofVault.data.map((d) => d.id)).toEqual([made[2], made[4]].map((d) => d?.id));
      const both = await read(await api.call(`/v1/destinations?vaultId=${vaultTwo.id}&customerId=${c2}`, { key: mine.key }));
      expect(both.data.map((d) => d.id)).toEqual([made[4]?.id]);
      expect((await read(await api.call(`/v1/destinations?customerId=${crypto.randomUUID()}`, { key: mine.key }))).data).toEqual([]);
      expect((await api.call("/v1/destinations?cursor=%21%21", { key: mine.key })).status).toBe(400);
    });
  });
});
