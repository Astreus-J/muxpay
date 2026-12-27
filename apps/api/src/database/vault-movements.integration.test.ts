import type { QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, failure, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "./test-database.js";

/** What the database holds to for a vault movement (I-09): its own shape, its journal, and that history is not edited. */

let db: TestDatabase;
let seed = 8000;
const next = () => ++seed;

beforeAll(async () => {
  if (shouldRunDatabaseTests) db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  if (db) await db.drop();
});

const q = <R extends QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => db.pool.query<R>(text, values);
async function insertedId(text: string, values: unknown[]): Promise<string> {
  const [row] = (await q<{ id: string }>(text, values)).rows;
  if (row === undefined) throw new Error("query returned no rows");
  return row.id;
}

async function vaultOf(tenantId: string, network = "testnet", holdAsset = true) {
  const n = next();
  const assetId = await insertedId(
    `INSERT INTO assets (id, network, sac_contract_id, code, decimals) VALUES (gen_random_uuid(), $2::network, $1, 'MUXUSD', 7) RETURNING id`,
    [fakeStrkey("C", n), network],
  );
  const vaultId = await insertedId(
    `INSERT INTO vaults (id, tenant_id, network, contract_id, wasm_hash) VALUES (gen_random_uuid(), $1, $4::network, $2, $3) RETURNING id`,
    [tenantId, fakeStrkey("C", n + 1000), fakeWasmHash(n), network],
  );
  if (holdAsset) await q(`INSERT INTO vault_assets (vault_id, asset_id) VALUES ($1, $2)`, [vaultId, assetId]);
  return { vaultId, assetId };
}

async function world() {
  const tenantId = await insertedId(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), $1) RETURNING id`, [`t${next()}`]);
  return { tenantId, ...(await vaultOf(tenantId)) };
}
type World = Awaited<ReturnType<typeof world>>;

/** A raw event the movement can point at; one per call. */
async function rawEvent(network = "testnet"): Promise<string> {
  const eventId = `${String(BigInt(next()) << 32n).padStart(19, "0")}-0000000000`;
  await q(
    `INSERT INTO raw_events (network, event_id, ledger, closed_at, tx_hash, contract_id, topics, value) VALUES ($1::network, $2, 1, now(), $3, $4, '[]', 'AAAA')`,
    [network, eventId, "ab".repeat(32), fakeStrkey("C", next())],
  );
  return eventId;
}

interface MovementSpec {
  kind?: string;
  amount?: string;
  counterparty?: string | null;
  txHash?: string;
  ledger?: number;
  eventId?: string;
  network?: string;
}
async function movement(w: World, spec: MovementSpec = {}): Promise<string> {
  const kind = spec.kind ?? "outflow";
  const counterparty = spec.counterparty === undefined ? (kind === "outflow" ? fakeStrkey("C", next()) : null) : spec.counterparty;
  return insertedId(
    `INSERT INTO vault_movements (id, tenant_id, network, event_id, vault_id, asset_id, kind, amount, counterparty, tx_hash, ledger, occurred_at)
     VALUES (gen_random_uuid(), $1, $2::network, $3, $4, $5, $6::vault_movement_kind, $7, $8, $9, $10, now()) RETURNING id`,
    [
      w.tenantId,
      spec.network ?? "testnet",
      spec.eventId ?? (await rawEvent(spec.network ?? "testnet")),
      w.vaultId,
      w.assetId,
      kind,
      spec.amount ?? "5",
      counterparty,
      spec.txHash ?? "ab".repeat(32),
      spec.ledger ?? 1,
    ],
  );
}

const reject = async (promise: Promise<unknown>) => (await failure(promise))?.message ?? "";

describe.skipIf(!shouldRunDatabaseTests)("vault movements in the database", { tags: ["integration"] }, () => {
  describe("the movement", () => {
    it("accepts each kind with what it needs", async () => {
      const w = await world();
      await movement(w, { kind: "outflow" });
      await movement(w, { kind: "burn" });
      await movement(w, { kind: "clawback" });
      expect((await q(`SELECT 1 FROM vault_movements WHERE vault_id = $1`, [w.vaultId])).rowCount).toBe(3);
    });

    it("needs an address for an outflow and none for a burn or a clawback", async () => {
      const w = await world();
      expect(await reject(movement(w, { kind: "outflow", counterparty: null }))).toContain("vault_movements_counterparty_follows_kind");
      expect(await reject(movement(w, { kind: "outflow", counterparty: "not an address" }))).toContain("vault_movements_counterparty_follows_kind");
      for (const kind of ["burn", "clawback"]) {
        expect(await reject(movement(w, { kind, counterparty: fakeStrkey("C", next()) })), kind).toContain("vault_movements_counterparty_follows_kind");
      }
    });

    it("holds the amount to 1 through i128::MAX", async () => {
      const w = await world();
      const max = "170141183460469231731687303715884105727";
      await movement(w, { amount: max });
      for (const amount of ["0", "-1", "170141183460469231731687303715884105728"]) {
        expect(await reject(movement(w, { amount })), amount).toContain("vault_movements_amount_range");
      }
    });

    it("holds the transaction hash and the ledger to their shapes", async () => {
      const w = await world();
      expect(await reject(movement(w, { txHash: "AB".repeat(32) }))).toContain("vault_movements_tx_hash_format");
      expect(await reject(movement(w, { ledger: 0 }))).toContain("vault_movements_ledger_range");
    });

    it("is one per chain event", async () => {
      const w = await world();
      const eventId = await rawEvent();
      await movement(w, { eventId });
      expect(await reject(movement(w, { eventId }))).toContain("vault_movements_network_event_id_key");
    });

    it("is of an event that was stored, an asset the vault holds, and a vault of its own tenant and network", async () => {
      const w = await world();
      expect(await reject(movement(w, { eventId: "0000000000000000001-0000000000" }))).toContain("vault_movements_network_event_id_fkey");

      const notHeld = await vaultOf(w.tenantId, "testnet", false);
      expect(await reject(movement({ ...w, ...notHeld }))).toContain("vault_movements_vault_id_asset_id_fkey");

      const other = await world();
      expect(await reject(movement({ ...w, vaultId: other.vaultId, assetId: other.assetId }))).toContain("vault_movements_tenant_id_vault_id_fkey");

      const mainnet = await vaultOf(w.tenantId, "mainnet");
      expect(await reject(movement({ ...w, ...mainnet }, { network: "testnet" }))).toContain("vault_movements_vault_id_network_fkey");
    });

    it("cannot be changed or deleted, or the table emptied, also by its owner", async () => {
      const w = await world();
      const id = await movement(w);
      for (const sql of [
        `UPDATE vault_movements SET amount = 6 WHERE id = '${id}'`,
        `DELETE FROM vault_movements WHERE id = '${id}'`,
        `TRUNCATE vault_movements CASCADE`,
      ]) {
        const error = await failure(q(sql));
        expect(error, sql).toMatchObject({ code: "23000" });
        expect(error?.message, sql).toContain("append-only");
      }
      // Without CASCADE Postgres refuses first: the journals refer to the table.
      expect(await failure(q(`TRUNCATE vault_movements`))).toMatchObject({ code: "0A000" });
      expect((await q(`SELECT amount FROM vault_movements WHERE id = $1`, [id])).rows[0]).toMatchObject({ amount: "5" });
    });

    it("keeps a vault from being deleted while a movement names it", async () => {
      const w = await world();
      await movement(w);
      const error = await failure(q(`DELETE FROM vaults WHERE id = $1`, [w.vaultId]));
      expect(["23503", "23001"]).toContain(error?.code);
    });
  });

  describe("its journal", () => {
    const outflowsAccount = (w: World) =>
      insertedId(`INSERT INTO accounts (id, tenant_id, type, vault_id, asset_id) VALUES (gen_random_uuid(), $1, 'vault_outflows', $2, $3) RETURNING id`, [
        w.tenantId,
        w.vaultId,
        w.assetId,
      ]);
    const holdingsAccount = (w: World) =>
      insertedId(`INSERT INTO accounts (id, tenant_id, type, vault_id, asset_id) VALUES (gen_random_uuid(), $1, 'vault_holdings', $2, $3) RETURNING id`, [
        w.tenantId,
        w.vaultId,
        w.assetId,
      ]);

    async function book(w: World, movementId: string, legs: [string, string][]): Promise<string> {
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN");
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO journals (id, tenant_id, kind, movement_id) VALUES (gen_random_uuid(), $1, 'movement', $2) RETURNING id`,
          [w.tenantId, movementId],
        );
        const journalId = rows[0]?.id;
        for (const [account, amount] of legs) {
          await client.query(`INSERT INTO postings (tenant_id, journal_id, account_id, asset_id, amount) VALUES ($1, $2, $3, $4, $5)`, [
            w.tenantId,
            journalId,
            account,
            w.assetId,
            amount,
          ]);
        }
        await client.query("COMMIT");
        return journalId ?? "";
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    it("is a journal of the kind movement with two balanced postings", async () => {
      const w = await world();
      const id = await movement(w);
      const journalId = await book(w, id, [
        [await holdingsAccount(w), "-5"],
        [await outflowsAccount(w), "5"],
      ]);
      expect((await q(`SELECT kind, movement_id, payment_id FROM journals WHERE id = $1`, [journalId])).rows[0]).toEqual({
        kind: "movement",
        movement_id: id,
        payment_id: null,
      });
    });

    it("is refused at commit when it does not balance", async () => {
      const w = await world();
      const id = await movement(w);
      const message = await reject(book(w, id, [[await holdingsAccount(w), "-5"]]));
      expect(message).toContain("is not balanced");
      expect((await q(`SELECT 1 FROM journals WHERE movement_id = $1`, [id])).rowCount).toBe(0);
    });

    it("is one per movement", async () => {
      const w = await world();
      const id = await movement(w);
      const holdings = await holdingsAccount(w);
      const outflows = await outflowsAccount(w);
      await book(w, id, [
        [holdings, "-5"],
        [outflows, "5"],
      ]);
      const message = await reject(
        book(w, id, [
          [holdings, "-5"],
          [outflows, "5"],
        ]),
      );
      expect(message).toContain("journals_kind_movement_id_key");
    });

    it("names its movement and no payment, and nothing else names a movement", async () => {
      const w = await world();
      const id = await movement(w);
      expect(await reject(q(`INSERT INTO journals (id, tenant_id, kind) VALUES (gen_random_uuid(), $1, 'movement')`, [w.tenantId]))).toContain(
        "journals_movement_link",
      );
      expect(
        await reject(q(`INSERT INTO journals (id, tenant_id, kind, movement_id) VALUES (gen_random_uuid(), $1, 'payment', $2)`, [w.tenantId, id])),
      ).toContain("journals_movement_link");
      expect(
        await reject(q(`INSERT INTO journals (id, tenant_id, kind, movement_id) VALUES (gen_random_uuid(), $1, 'adjustment', $2)`, [w.tenantId, id])),
      ).toContain("journals_movement_link");
    });

    it("belongs to the tenant of its movement", async () => {
      const w = await world();
      const other = await world();
      const id = await movement(w);
      const message = await reject(
        q(`INSERT INTO journals (id, tenant_id, kind, movement_id) VALUES (gen_random_uuid(), $1, 'movement', $2)`, [other.tenantId, id]),
      );
      expect(message).toContain("journals_tenant_id_movement_id_fkey");
    });
  });

  describe("the outflows account", () => {
    it("belongs to a vault and to no customer, like the vault's other accounts", async () => {
      const w = await world();
      const customerId = await insertedId(`INSERT INTO customers (id, tenant_id) VALUES (gen_random_uuid(), $1) RETURNING id`, [w.tenantId]);
      await q(`INSERT INTO accounts (id, tenant_id, type, vault_id, asset_id) VALUES (gen_random_uuid(), $1, 'vault_outflows', $2, $3)`, [
        w.tenantId,
        w.vaultId,
        w.assetId,
      ]);
      expect(
        await reject(
          q(`INSERT INTO accounts (id, tenant_id, type, vault_id, customer_id, asset_id) VALUES (gen_random_uuid(), $1, 'vault_outflows', $2, $3, $4)`, [
            w.tenantId,
            w.vaultId,
            customerId,
            w.assetId,
          ]),
        ),
      ).toContain("accounts_type_columns");
      expect(
        await reject(q(`INSERT INTO accounts (id, tenant_id, type, asset_id) VALUES (gen_random_uuid(), $1, 'vault_outflows', $2)`, [w.tenantId, w.assetId])),
      ).toContain("accounts_type_columns");
    });

    it("is one per vault and asset", async () => {
      const w = await world();
      const insert = () =>
        q(`INSERT INTO accounts (id, tenant_id, type, vault_id, asset_id) VALUES (gen_random_uuid(), $1, 'vault_outflows', $2, $3)`, [
          w.tenantId,
          w.vaultId,
          w.assetId,
        ]);
      await insert();
      expect(await reject(insert())).toContain("accounts_type_vault_id_customer_id_asset_id_key");
    });
  });
});
