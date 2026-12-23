import type { QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertPaymentRow } from "../testing/payment-rows.js";
import { createTestDatabase, failure, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "./test-database.js";

let db: TestDatabase;
let seed = 7000;
const next = () => ++seed;

beforeAll(async () => {
  if (shouldRunDatabaseTests) db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  if (db) await db.drop();
});

const q = <R extends QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => db.pool.query<R>(text, values);
function onlyRow<R>(rows: R[]): R {
  const [row] = rows;
  if (row === undefined) throw new Error("query returned no rows");
  return row;
}
const insertedId = async (text: string, values: unknown[]): Promise<string> => onlyRow((await q<{ id: string }>(text, values)).rows).id;

const tenant = () => insertedId(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), $1) RETURNING id`, [`t${next()}`]);
const customer = (tenantId: string) => insertedId(`INSERT INTO customers (id, tenant_id) VALUES (gen_random_uuid(), $1) RETURNING id`, [tenantId]);
const asset = () =>
  insertedId(`INSERT INTO assets (id, network, sac_contract_id, code, decimals) VALUES (gen_random_uuid(), 'testnet', $1, 'MUXUSD', 7) RETURNING id`, [
    fakeStrkey("C", next()),
  ]);
const vault = (tenantId: string) => {
  const n = next();
  return insertedId(`INSERT INTO vaults (id, tenant_id, network, contract_id, wasm_hash) VALUES (gen_random_uuid(), $1, 'testnet', $2, $3) RETURNING id`, [
    tenantId,
    fakeStrkey("C", n),
    fakeWasmHash(n),
  ]);
};

type AccountColumns = { tenant: string; type: string; vault?: string | null; customer?: string | null; asset: string };
const insertAccount = (a: AccountColumns) =>
  q<{ id: string }>(
    `INSERT INTO accounts (id, tenant_id, type, vault_id, customer_id, asset_id) VALUES (gen_random_uuid(), $1, $2::account_type, $3, $4, $5) RETURNING id`,
    [a.tenant, a.type, a.vault ?? null, a.customer ?? null, a.asset],
  );
const account = async (a: AccountColumns): Promise<string> => onlyRow((await insertAccount(a)).rows).id;

interface Line {
  account: string;
  asset: string;
  amount: bigint;
}

/** Inserts a journal with its postings in one transaction. A violation of a deferred rule rejects at COMMIT. */
async function book(tenantId: string, lines: Line[], options: { kind?: string; paymentId?: string | null } = {}): Promise<string> {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO journals (id, tenant_id, kind, payment_id) VALUES (gen_random_uuid(), $1, $2::journal_kind, $3) RETURNING id`,
      [tenantId, options.kind ?? "adjustment", options.paymentId ?? null],
    );
    const journalId = onlyRow(rows).id;
    for (const line of lines) {
      await client.query(`INSERT INTO postings (tenant_id, journal_id, account_id, asset_id, amount) VALUES ($1, $2, $3, $4, $5)`, [
        tenantId,
        journalId,
        line.account,
        line.asset,
        String(line.amount),
      ]);
    }
    await client.query("COMMIT");
    return journalId;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

interface World {
  tenant: string;
  asset: string;
  vault: string;
  holdings: string;
  customerAccount: string;
}

/** A tenant with a vault, an asset, a vault_holdings account and a customer account. */
async function world(): Promise<World> {
  const t = await tenant();
  const [a, v, c] = [await asset(), await vault(t), await customer(t)];
  return {
    tenant: t,
    asset: a,
    vault: v,
    holdings: await account({ tenant: t, type: "vault_holdings", vault: v, asset: a }),
    customerAccount: await account({ tenant: t, type: "customer", customer: c, asset: a }),
  };
}

describe.skipIf(!shouldRunDatabaseTests)("accounts", { tags: ["integration"] }, () => {
  it("are unique per type, vault, customer and asset even though one of vault and customer is NULL", async () => {
    const w = await world();
    const vaultDuplicate = await failure(insertAccount({ tenant: w.tenant, type: "vault_holdings", vault: w.vault, asset: w.asset }));
    expect(vaultDuplicate?.code).toBe("23505");

    const customerId = onlyRow((await q<{ customer_id: string }>(`SELECT customer_id FROM accounts WHERE id = $1`, [w.customerAccount])).rows).customer_id;
    const customerDuplicate = await failure(insertAccount({ tenant: w.tenant, type: "customer", customer: customerId, asset: w.asset }));
    expect(customerDuplicate?.code).toBe("23505");
  });

  it("allow the same vault with another type or another asset", async () => {
    const w = await world();
    await expect(insertAccount({ tenant: w.tenant, type: "unattributed", vault: w.vault, asset: w.asset })).resolves.toBeDefined();
    await expect(insertAccount({ tenant: w.tenant, type: "vault_holdings", vault: w.vault, asset: await asset() })).resolves.toBeDefined();
  });

  it("set vault_id for vault accounts and customer_id for customer accounts, never both and never neither", async () => {
    const w = await world();
    const c = await customer(w.tenant);
    const invalid: AccountColumns[] = [
      { tenant: w.tenant, type: "customer", vault: w.vault, customer: c, asset: w.asset },
      { tenant: w.tenant, type: "customer", asset: w.asset },
      { tenant: w.tenant, type: "unattributed", asset: w.asset },
      { tenant: w.tenant, type: "reversal_payable", asset: w.asset },
      { tenant: w.tenant, type: "reversal_payable", vault: w.vault, customer: c, asset: w.asset },
      { tenant: w.tenant, type: "vault_holdings", vault: w.vault, customer: c, asset: w.asset },
    ];
    for (const columns of invalid) {
      expect((await failure(insertAccount(columns)))?.constraint).toBe("accounts_type_columns");
    }
  });

  it("cannot reference another tenant's vault or customer", async () => {
    const [mine, other] = [await world(), await world()];
    const foreignVault = await failure(insertAccount({ tenant: mine.tenant, type: "unattributed", vault: other.vault, asset: mine.asset }));
    expect(foreignVault?.code).toBe("23503");
    const foreignCustomer = await failure(insertAccount({ tenant: mine.tenant, type: "customer", customer: await customer(other.tenant), asset: mine.asset }));
    expect(foreignCustomer?.code).toBe("23503");
  });
});

describe.skipIf(!shouldRunDatabaseTests)("journals and postings", { tags: ["integration"] }, () => {
  it("commit when the postings of the journal sum to zero", async () => {
    const w = await world();
    const journal = await book(w.tenant, [
      { account: w.holdings, asset: w.asset, amount: 1_000n },
      { account: w.customerAccount, asset: w.asset, amount: -1_000n },
    ]);
    const { rows } = await q<{ total: string; lines: number }>(
      `SELECT SUM(amount)::text AS total, COUNT(*)::int AS lines FROM postings WHERE journal_id = $1`,
      [journal],
    );
    expect(onlyRow(rows)).toEqual({ total: "0", lines: 2 });
  });

  it("fail at commit, not at insert, when the postings do not sum to zero", async () => {
    const w = await world();
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      const journal = onlyRow(
        (await client.query<{ id: string }>(`INSERT INTO journals (id, tenant_id, kind) VALUES (gen_random_uuid(), $1, 'adjustment') RETURNING id`, [w.tenant]))
          .rows,
      ).id;
      await expect(
        client.query(`INSERT INTO postings (tenant_id, journal_id, account_id, asset_id, amount) VALUES ($1, $2, $3, $4, 1000)`, [
          w.tenant,
          journal,
          w.holdings,
          w.asset,
        ]),
      ).resolves.toBeDefined();
      expect((await failure(client.query("COMMIT")))?.code).toBe("23514");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("reject postings that are off by one base unit", async () => {
    const w = await world();
    const unbalanced = book(w.tenant, [
      { account: w.holdings, asset: w.asset, amount: 1_000n },
      { account: w.customerAccount, asset: w.asset, amount: -999n },
    ]);
    expect((await failure(unbalanced))?.code).toBe("23514");
  });

  it("balance each asset on its own: +X of one asset does not offset -X of another", async () => {
    const w = await world();
    const otherAsset = await asset();
    const otherHoldings = await account({ tenant: w.tenant, type: "vault_holdings", vault: w.vault, asset: otherAsset });
    const crossAsset = book(w.tenant, [
      { account: w.holdings, asset: w.asset, amount: 500n },
      { account: otherHoldings, asset: otherAsset, amount: -500n },
    ]);
    expect((await failure(crossAsset))?.code).toBe("23514");
  });

  it("reject a journal without postings", async () => {
    const w = await world();
    expect((await failure(book(w.tenant, [])))?.code).toBe("23514");
  });

  it("reject a zero amount", async () => {
    const w = await world();
    const zero = book(w.tenant, [
      { account: w.holdings, asset: w.asset, amount: 0n },
      { account: w.customerAccount, asset: w.asset, amount: 0n },
    ]);
    expect((await failure(zero))?.constraint).toBe("postings_amount_not_zero");
  });

  it("hold the largest i128 exactly", async () => {
    const w = await world();
    const max = 2n ** 127n - 1n;
    const journal = await book(w.tenant, [
      { account: w.holdings, asset: w.asset, amount: max },
      { account: w.customerAccount, asset: w.asset, amount: -max },
    ]);
    const { rows } = await q<{ largest: string }>(`SELECT MAX(amount)::text AS largest FROM postings WHERE journal_id = $1`, [journal]);
    expect(BigInt(onlyRow(rows).largest)).toBe(max);
  });

  it("book a payment once: (kind, payment_id) is unique, other kinds and NULL ids are not limited", async () => {
    const w = await world();
    const lines: Line[] = [
      { account: w.holdings, asset: w.asset, amount: 10n },
      { account: w.customerAccount, asset: w.asset, amount: -10n },
    ];
    const paymentId = await insertPaymentRow(db.pool, { tenantId: w.tenant, vaultId: w.vault, assetId: w.asset });
    await book(w.tenant, lines, { kind: "payment", paymentId });
    expect((await failure(book(w.tenant, lines, { kind: "payment", paymentId })))?.code).toBe("23505");
    await expect(book(w.tenant, lines, { kind: "reversal", paymentId })).resolves.toBeDefined();
    await expect(book(w.tenant, lines, { kind: "adjustment" })).resolves.toBeDefined();
    await expect(book(w.tenant, lines, { kind: "adjustment" })).resolves.toBeDefined();
  });

  it("name a payment on payment and reversal journals only (journals_payment_link)", async () => {
    const w = await world();
    const lines: Line[] = [
      { account: w.holdings, asset: w.asset, amount: 10n },
      { account: w.customerAccount, asset: w.asset, amount: -10n },
    ];
    const paymentId = await insertPaymentRow(db.pool, { tenantId: w.tenant, vaultId: w.vault, assetId: w.asset });
    for (const kind of ["payment", "reversal"]) expect((await failure(book(w.tenant, lines, { kind })))?.code, `${kind} without a payment`).toBe("23514");
    expect((await failure(book(w.tenant, lines, { kind: "adjustment", paymentId })))?.code, "adjustment with a payment").toBe("23514");
  });

  it("cannot post to another tenant's account", async () => {
    const [mine, other] = [await world(), await world()];
    const crossTenant = book(mine.tenant, [
      { account: other.holdings, asset: other.asset, amount: 10n },
      { account: other.customerAccount, asset: other.asset, amount: -10n },
    ]);
    expect((await failure(crossTenant))?.code).toBe("23503");
  });

  it("cannot post an asset that differs from the account's asset", async () => {
    const w = await world();
    const otherAsset = await asset();
    const wrongAsset = book(w.tenant, [
      { account: w.holdings, asset: otherAsset, amount: 10n },
      { account: w.customerAccount, asset: otherAsset, amount: -10n },
    ]);
    expect((await failure(wrongAsset))?.code).toBe("23503");
  });
});

describe.skipIf(!shouldRunDatabaseTests)("append-only ledger", { tags: ["integration"] }, () => {
  let w: World;
  let journal: string;

  beforeAll(async () => {
    if (!shouldRunDatabaseTests) return;
    w = await world();
    journal = await book(w.tenant, [
      { account: w.holdings, asset: w.asset, amount: 70n },
      { account: w.customerAccount, asset: w.asset, amount: -70n },
    ]);
  });

  const mutations: [string, () => string][] = [
    ["UPDATE postings", () => `UPDATE postings SET amount = 1 WHERE journal_id = '${journal}'`],
    ["DELETE postings", () => `DELETE FROM postings WHERE journal_id = '${journal}'`],
    ["UPDATE journals", () => `UPDATE journals SET kind = 'adjustment' WHERE id = '${journal}'`],
    ["DELETE journals", () => `DELETE FROM journals WHERE id = '${journal}'`],
    ["UPDATE accounts", () => `UPDATE accounts SET asset_id = asset_id WHERE id = '${w.holdings}'`],
    ["DELETE accounts", () => `DELETE FROM accounts WHERE id = '${w.holdings}'`],
    ["TRUNCATE postings", () => `TRUNCATE postings`],
    ["TRUNCATE journals", () => `TRUNCATE journals CASCADE`],
    ["TRUNCATE accounts", () => `TRUNCATE accounts CASCADE`],
  ];

  it.each(mutations)("rejects %s", async (_name, statement) => {
    expect((await failure(q(statement())))?.code).toBe("23000");
    const { rows } = await q<{ lines: number }>(`SELECT COUNT(*)::int AS lines FROM postings WHERE journal_id = $1`, [journal]);
    expect(onlyRow(rows).lines).toBe(2);
  });
});
