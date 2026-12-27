import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertPaymentRow } from "../testing/payment-rows.js";
import { createTestDatabase, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { MAX_I128 } from "./amounts.js";
import { customerBalance, unattributedBalance, vaultHoldings } from "./balances.js";
import { postPayment, type PaymentPostingInput } from "./payment-posting.js";

let db: TestDatabase;
let seed = 100;

beforeAll(async () => {
  if (shouldRunDatabaseTests) db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  if (db) await db.drop();
});

interface World {
  tenantId: string;
  vaultId: string;
  assetId: string;
  customerId: string;
}

async function world(): Promise<World> {
  const n = ++seed;
  const tenantId = (await db.prisma.tenant.create({ data: { name: `t${n}` } })).id;
  return {
    tenantId,
    vaultId: (await db.prisma.vault.create({ data: { tenantId, network: "testnet", contractId: fakeStrkey("C", n), wasmHash: fakeWasmHash(n) } })).id,
    assetId: (await db.prisma.asset.create({ data: { network: "testnet", sacContractId: fakeStrkey("C", n + 5000), code: "MUXUSD", decimals: 7 } })).id,
    customerId: (await db.prisma.customer.create({ data: { tenantId } })).id,
  };
}

/**
 * A payment to book. The `payments` row has to exist (journals reference it) and is created here, attributed or not;
 * its own amount is irrelevant, so it is always 1 and the ledger gets the amount under test.
 */
async function confirmed(w: World, amount: bigint): Promise<PaymentPostingInput> {
  return { ...w, paymentId: await insertPaymentRow(db.pool, { ...w, customerId: w.customerId }), amount };
}
async function unattributed(w: World, amount: bigint): Promise<PaymentPostingInput> {
  return { ...w, paymentId: await insertPaymentRow(db.pool, { ...w, customerId: null }), amount, customerId: null };
}
const post = (input: PaymentPostingInput) => db.prisma.$transaction((tx) => postPayment(tx, input));

describe.skipIf(!shouldRunDatabaseTests)("postPayment", { tags: ["integration"] }, () => {
  it("debits the vault and credits the customer for a confirmed payment", async () => {
    const w = await world();
    const { journalId, created } = await post(await confirmed(w, 2_500n));

    expect(created).toBe(true);
    const postings = await db.prisma.posting.findMany({ where: { journalId }, include: { account: true } });
    expect(postings.map((p) => [p.account.type, p.amount.toFixed(0)]).sort()).toEqual([
      ["customer", "-2500"],
      ["vault_holdings", "2500"],
    ]);
    expect(await vaultHoldings(db.prisma, w.vaultId, w.assetId)).toBe(2_500n);
    expect(await customerBalance(db.prisma, w.tenantId, w.customerId, w.assetId)).toBe(2_500n);
  });

  it("credits the unattributed account when there is no customer", async () => {
    const w = await world();
    await post(await unattributed(w, 700n));

    expect(await vaultHoldings(db.prisma, w.vaultId, w.assetId)).toBe(700n);
    expect(await unattributedBalance(db.prisma, w.vaultId, w.assetId)).toBe(700n);
    expect(await customerBalance(db.prisma, w.tenantId, w.customerId, w.assetId)).toBe(0n);
  });

  it("books the journal under the payment id", async () => {
    const w = await world();
    const input = await confirmed(w, 5n);
    const { journalId } = await post(input);
    expect(await db.prisma.journal.findUniqueOrThrow({ where: { id: journalId } })).toMatchObject({
      kind: "payment",
      paymentId: input.paymentId,
      tenantId: w.tenantId,
    });
  });

  it("inserts nothing the second time for the same payment", async () => {
    const w = await world();
    const input = await confirmed(w, 100n);
    const first = await post(input);
    const second = await post(input);

    expect(second).toEqual({ journalId: first.journalId, created: false });
    expect(await db.prisma.journal.count({ where: { paymentId: input.paymentId } })).toBe(1);
    expect(await db.prisma.posting.count({ where: { journalId: first.journalId } })).toBe(2);
    expect(await vaultHoldings(db.prisma, w.vaultId, w.assetId)).toBe(100n);
  });

  it("books one journal when the same payment is posted by many callers at once", async () => {
    const w = await world();
    const input = await confirmed(w, 40n);
    const results = await Promise.all(Array.from({ length: 10 }, () => post(input)));

    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.journalId)).size).toBe(1);
    expect(await customerBalance(db.prisma, w.tenantId, w.customerId, w.assetId)).toBe(40n);
  });

  it("handles amounts up to i128::MAX exactly", async () => {
    const w = await world();
    await post(await confirmed(w, MAX_I128));

    expect(await vaultHoldings(db.prisma, w.vaultId, w.assetId)).toBe(MAX_I128);
    expect(await customerBalance(db.prisma, w.tenantId, w.customerId, w.assetId)).toBe(MAX_I128);
  });

  it("sums the payments of a customer", async () => {
    const w = await world();
    for (const amount of [10n, 20n, 30n]) await post(await confirmed(w, amount));
    expect(await customerBalance(db.prisma, w.tenantId, w.customerId, w.assetId)).toBe(60n);
  });

  it("rejects amounts that cannot come from a chain event, before touching the database", async () => {
    const w = await world();
    for (const amount of [0n, -5n, MAX_I128 + 1n]) await expect(post(await confirmed(w, amount))).rejects.toThrow(RangeError);
    expect(await db.prisma.journal.count({ where: { tenantId: w.tenantId } })).toBe(0);
  });

  it("leaves nothing behind when the caller's transaction rolls back", async () => {
    const w = await world();
    const input = await confirmed(w, 90n);
    await expect(
      db.prisma.$transaction(async (tx) => {
        await postPayment(tx, input);
        throw new Error("page failed");
      }),
    ).rejects.toThrow("page failed");

    expect(await db.prisma.journal.count({ where: { paymentId: input.paymentId } })).toBe(0);
    expect((await post(input)).created).toBe(true);
  });

  it("refuses a customer of another tenant", async () => {
    const [mine, other] = [await world(), await world()];
    await expect(post({ ...(await confirmed(mine, 10n)), customerId: other.customerId })).rejects.toThrow();
    expect(await db.prisma.journal.count({ where: { tenantId: mine.tenantId } })).toBe(0);
  });

  it("keeps the balances of different assets apart, and never reads another tenant's", async () => {
    const w = await world();
    const eur = (await db.prisma.asset.create({ data: { network: "testnet", sacContractId: fakeStrkey("C", ++seed + 9000), code: "MUXEUR", decimals: 7 } })).id;
    await post(await confirmed(w, 10n));
    await post(await unattributed(w, 3n));
    await post(await confirmed({ ...w, assetId: eur }, 7n));
    await post(await unattributed({ ...w, assetId: eur }, 4n));

    expect(await vaultHoldings(db.prisma, w.vaultId, w.assetId)).toBe(13n);
    expect(await vaultHoldings(db.prisma, w.vaultId, eur)).toBe(11n);
    expect(await customerBalance(db.prisma, w.tenantId, w.customerId, w.assetId)).toBe(10n);
    expect(await customerBalance(db.prisma, w.tenantId, w.customerId, eur)).toBe(7n);
    expect(await unattributedBalance(db.prisma, w.vaultId, w.assetId)).toBe(3n);
    expect(await unattributedBalance(db.prisma, w.vaultId, eur)).toBe(4n);

    const other = await world();
    expect(await customerBalance(db.prisma, other.tenantId, w.customerId, w.assetId)).toBe(0n);
  });
});
