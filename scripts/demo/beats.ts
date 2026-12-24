import { NotFoundError } from "@muxpay/sdk";
import type { MuxPay } from "@muxpay/sdk";
import { encodeWAddress } from "@muxpay/stellar";
import { DemoError } from "./config.ts";
import type { DemoConfig } from "./config.ts";
import { UNIT, allPayments, ensureCustomer, ensureDestination, formatAmount, problems, waitForPayment } from "./scenario.ts";
import type { Log, Payment, Prepared, RunDeps } from "./scenario.ts";

/** What the resilience beats count in the database, at one moment. */
export interface Counts {
  readonly rawEvents: number;
  readonly payments: number;
  readonly unattributed: number;
  readonly journals: number;
  readonly postings: number;
  /** A fingerprint of every payment's id, status, customer and amount: equal digests mean equal content, not only equal counts. */
  readonly digest: string;
}

export interface CursorState {
  readonly streamKey: string;
  readonly lastLedger: number;
  readonly status: string;
}

export interface Database {
  counts(): Promise<Counts>;
  cursors(): Promise<CursorState[]>;
  /** Moves a stopped indexer's cursor back so that it reads `ledger + 1` next. */
  rewind(streamKey: string, ledger: number): Promise<void>;
  close(): Promise<void>;
}

export interface Indexer {
  stop(): Promise<void>;
  start(): Promise<void>;
}

export interface BeatDeps extends RunDeps {
  readonly db: Database;
  readonly indexer: Indexer;
}

export type BeatName = "unattributed" | "restart" | "replay" | "isolation";
export const ALL_BEATS: readonly BeatName[] = ["unattributed", "restart", "replay", "isolation"];

/** Amounts that tell the beats' payments apart from the three of the scenario. */
export const PLAIN_AMOUNT = 15n * (UNIT / 10n);
export const UNISSUED_AMOUNT = 25n * (UNIT / 10n);
export const BEFORE_RESTART_AMOUNT = 2n * UNIT;
export const WHILE_DOWN_AMOUNT = 3n * UNIT;

/** An id the vault never issued: destinations are numbered from 1, so a number this large is free until someone asks for it. */
const FIRST_UNISSUED_ID = 4_000_000_000_000n;

export interface BeatResult {
  readonly name: BeatName;
  readonly lines: readonly string[];
}

export function describeCounts(counts: Counts): string {
  return `raw_events ${counts.rawEvents}, payments ${counts.payments} (${counts.unattributed} unattributed), journals ${counts.journals}, postings ${counts.postings}`;
}

/** The differences between two snapshots, one per field; empty when they are the same. */
export function differences(before: Counts, after: Counts): string[] {
  const out: string[] = [];
  const fields = ["rawEvents", "payments", "unattributed", "journals", "postings"] as const;
  for (const field of fields) {
    if (before[field] !== after[field]) out.push(`${field} went from ${before[field]} to ${after[field]}`);
  }
  if (before.digest !== after.digest) out.push("the content of the payments changed");
  return out;
}

function assertSame(label: string, before: Counts, after: Counts): void {
  const changed = differences(before, after);
  if (changed.length > 0) throw new DemoError(`${label}: the records are not the same: ${changed.join("; ")}.`);
}

function assertAdded(
  label: string,
  before: Counts,
  after: Counts,
  added: { rawEvents: number; payments: number; unattributed: number; journals: number; postings: number },
): void {
  const wrong: string[] = [];
  for (const field of ["rawEvents", "payments", "unattributed", "journals", "postings"] as const) {
    if (after[field] - before[field] !== added[field]) wrong.push(`${field} grew by ${after[field] - before[field]}, expected ${added[field]}`);
  }
  if (wrong.length > 0) throw new DemoError(`${label}: ${wrong.join("; ")}.`);
}

function payerAt(config: DemoConfig, index: number): DemoConfig["payers"][number] {
  const payer = config.payers[index];
  if (payer === undefined) throw new DemoError("The demo needs three payers.");
  return payer;
}

/** The first mux id above everything the vault issued that the API has no destination for. */
async function unissuedId(mux: MuxPay, vaultId: string): Promise<bigint> {
  const issued = new Set<string>();
  for await (const destination of mux.destinations.list({ vaultId, limit: 100 })) issued.add(destination.muxId);
  let id = FIRST_UNISSUED_ID;
  while (issued.has(id.toString())) id += 1n;
  return id;
}

async function existing(mux: MuxPay, query: Record<string, string>, amount: bigint, prepared: Prepared): Promise<Payment | undefined> {
  return (await allPayments(mux, query)).find(
    (payment) => payment.amount === amount.toString() && payment.vaultId === prepared.vault.id && payment.assetId === prepared.asset.id,
  );
}

function check(payment: Payment, expected: Parameters<typeof problems>[1], what: string): void {
  const wrong = problems(payment, expected);
  if (wrong.length > 0) throw new DemoError(`${what}: payment ${payment.id} (${payment.txHash}): ${wrong.join("; ")}.`);
}

/** Two transfers the vault cannot attribute: one to its plain `C...` address, one to a `W...` whose id it never issued. */
export async function unattributedBeat(mux: MuxPay, config: DemoConfig, prepared: Prepared, deps: BeatDeps, options: { again: boolean }): Promise<BeatResult> {
  const { vault, asset } = prepared;
  const payer = payerAt(config, 2);
  const lines: string[] = [];
  const id = await unissuedId(mux, vault.id);
  const targets = [
    { what: "plain vault address", destination: vault.contractId, amount: PLAIN_AMOUNT },
    { what: `W address with the unissued id ${id}`, destination: encodeWAddress(vault.contractId, id), amount: UNISSUED_AMOUNT },
  ];
  for (const target of targets) {
    let payment = options.again ? undefined : await existing(mux, { status: "unattributed", vaultId: vault.id }, target.amount, prepared);
    let sent = false;
    if (payment === undefined) {
      deps.log(`pay      ${formatAmount(target.amount)} ${config.assetCode} from ${payer.address} to the ${target.what}`);
      const { txHash, ledger } = await deps.chain.pay({ payer, destination: target.destination, amount: target.amount });
      deps.log(`sent     ${txHash} (ledger ${ledger}); waiting for the indexer`);
      payment = await waitForPayment(mux, txHash, deps);
      sent = true;
    }
    check(
      payment,
      { status: "unattributed", customerId: null, destinationId: null, vaultId: vault.id, assetId: asset.id, amount: target.amount.toString() },
      `The ${target.what}`,
    );
    lines.push(
      `${target.what}: payment ${payment.id} ${payment.status}, no customer, ${formatAmount(payment.amount)} ${config.assetCode}, tx ${payment.txHash}${sent ? "" : " (already recorded)"}`,
    );
  }
  return { name: "unattributed", lines };
}

async function beatCustomer(mux: MuxPay, prepared: Prepared, externalId: string): Promise<{ customerId: string; destinationId: string; wAddress: string }> {
  const { customer } = await ensureCustomer(mux, { externalId, name: externalId, amount: 0n });
  const { destination } = await ensureDestination(mux, customer, prepared.vault);
  return { customerId: customer.id, destinationId: destination.id, wAddress: destination.wAddress };
}

/**
 * One payment, the indexer killed, a second payment made while it is down, the indexer started again. The API has no
 * record of the second payment until the indexer is back, and then exactly one: two payments, two events, no more.
 */
export async function restartBeat(mux: MuxPay, config: DemoConfig, prepared: Prepared, deps: BeatDeps, options: { again: boolean }): Promise<BeatResult> {
  const { vault, asset } = prepared;
  const first = await beatCustomer(mux, prepared, "restart-a");
  const second = await beatCustomer(mux, prepared, "restart-b");
  const done = options.again ? undefined : await existing(mux, { customerId: second.customerId, status: "confirmed" }, WHILE_DOWN_AMOUNT, prepared);
  if (done !== undefined) {
    return {
      name: "restart",
      lines: [
        `skipped: payment ${done.id} of ${formatAmount(WHILE_DOWN_AMOUNT)} ${config.assetCode} was already made while the indexer was down (use --again to repeat)`,
      ],
    };
  }

  const before = await deps.db.counts();
  deps.log(`before   ${describeCounts(before)}`);

  deps.log(`pay      ${formatAmount(BEFORE_RESTART_AMOUNT)} ${config.assetCode} to restart-a, indexer running`);
  const one = await deps.chain.pay({ payer: payerAt(config, 0), destination: first.wAddress, amount: BEFORE_RESTART_AMOUNT });
  const paymentOne = await waitForPayment(mux, one.txHash, deps);
  check(
    paymentOne,
    { customerId: first.customerId, destinationId: first.destinationId, vaultId: vault.id, assetId: asset.id, amount: BEFORE_RESTART_AMOUNT.toString() },
    "The payment before the restart",
  );

  deps.log("stop     the indexer");
  await deps.indexer.stop();
  deps.log(`pay      ${formatAmount(WHILE_DOWN_AMOUNT)} ${config.assetCode} to restart-b, indexer down`);
  const two = await deps.chain.pay({ payer: payerAt(config, 1), destination: second.wAddress, amount: WHILE_DOWN_AMOUNT });
  await deps.sleep(deps.pollMs * 2);
  const early = (await allPayments(mux, {})).find((payment) => payment.txHash === two.txHash);
  if (early !== undefined) throw new DemoError("The API recorded a payment while the indexer was meant to be stopped: the stop command did not stop it.");
  deps.log(`down     tx ${two.txHash} is in ledger ${two.ledger}; the API has no payment for it yet`);

  deps.log("start    the indexer");
  await deps.indexer.start();
  const paymentTwo = await waitForPayment(mux, two.txHash, deps);
  check(
    paymentTwo,
    { customerId: second.customerId, destinationId: second.destinationId, vaultId: vault.id, assetId: asset.id, amount: WHILE_DOWN_AMOUNT.toString() },
    "The payment made while the indexer was down",
  );

  const after = await deps.db.counts();
  deps.log(`after    ${describeCounts(after)}`);
  assertAdded("After the restart", before, after, { rawEvents: 2, payments: 2, unattributed: 0, journals: 2, postings: 4 });
  return {
    name: "restart",
    lines: [
      `payment ${paymentOne.id} before the stop, payment ${paymentTwo.id} made while the indexer was down and recorded after it came back`,
      `rows added: raw_events 2, payments 2, journals 2, postings 4 (two payments, nothing doubled)`,
      `before: ${describeCounts(before)}`,
      `after:  ${describeCounts(after)}`,
    ],
  };
}

/** Waits until every cursor has read at least as far as it had, and none is in a gap. */
async function waitForCatchUp(deps: BeatDeps, target: ReadonlyMap<string, number>): Promise<CursorState[]> {
  const deadline = deps.now() + deps.waitMs;
  for (;;) {
    const cursors = await deps.db.cursors();
    const behind = cursors.filter((cursor) => cursor.status !== "running" || cursor.lastLedger < (target.get(cursor.streamKey) ?? 0));
    if (behind.length === 0) return cursors;
    if (deps.now() >= deadline) {
      const first = behind[0];
      const gap = first?.status !== "running";
      throw new DemoError(
        gap
          ? `The indexer reports a gap on ${first?.streamKey ?? "its stream"}: the node no longer serves the ledgers it was asked to read again. Pick a replay start inside the node's retention window (--replay-from-ledger).`
          : `The indexer did not read up to ledger ${target.get(first?.streamKey ?? "") ?? "?"} again within ${Math.round(deps.waitMs / 1000)} s (it is at ${first?.lastLedger ?? "?"}). Is it running?`,
      );
    }
    await deps.sleep(deps.pollMs);
  }
}

/**
 * The indexer is stopped, its cursor is moved back to the ledger before the first payment of the tenant, and it reads
 * everything again. Every row, and the content of every payment, is the same afterwards.
 */
export async function replayBeat(mux: MuxPay, deps: BeatDeps, options: { fromLedger: number | undefined }): Promise<BeatResult> {
  const payments = await allPayments(mux, {});
  const first = payments.reduce<number | undefined>(
    (lowest, payment) => (lowest === undefined || payment.ledger < lowest ? payment.ledger : lowest),
    undefined,
  );
  const from = options.fromLedger ?? first;
  if (from === undefined) throw new DemoError("There are no payments to replay: run scripts/demo/run.ts first.");
  const before = await deps.db.counts();
  const cursors = await deps.db.cursors();
  if (cursors.length === 0) throw new DemoError("The database has no indexer cursor: has the indexer ever run?");
  deps.log(`before   ${describeCounts(before)}`);
  const reached = new Map(cursors.map((cursor) => [cursor.streamKey, cursor.lastLedger]));
  const lowest = Math.min(...cursors.map((cursor) => cursor.lastLedger));
  if (from > lowest) throw new DemoError(`The replay would start at ledger ${from}, after the indexer's cursor (${lowest}): there is nothing to read again.`);

  deps.log("stop     the indexer");
  await deps.indexer.stop();
  for (const cursor of cursors) {
    deps.log(`rewind   ${cursor.streamKey}: ledger ${cursor.lastLedger} to ${from - 1}`);
    await deps.db.rewind(cursor.streamKey, from - 1);
  }
  deps.log("start    the indexer");
  await deps.indexer.start();
  const reread = await waitForCatchUp(deps, reached);
  const after = await deps.db.counts();
  deps.log(`after    ${describeCounts(after)}`);
  assertSame(`Replay of ledgers ${from} to ${Math.max(...reread.map((cursor) => cursor.lastLedger))}`, before, after);
  return {
    name: "replay",
    lines: [
      `the cursor went back to ledger ${from - 1} and the indexer read forward again to ledger ${Math.max(...reread.map((cursor) => cursor.lastLedger))}`,
      `before: ${describeCounts(before)}`,
      `after:  ${describeCounts(after)}`,
      "the rows and the content of every payment are identical",
    ],
  };
}

async function status(mux: MuxPay, path: string): Promise<number> {
  try {
    await mux.http.request({ method: "GET", path });
    return 200;
  } catch (error) {
    if (error instanceof NotFoundError) return 404;
    throw error;
  }
}

/** A second tenant asks for the first one's customer, payment and vault: all of them are 404, and its own lists are empty. */
export async function isolationBeat(mux: MuxPay, other: MuxPay, prepared: Prepared, log: Log): Promise<BeatResult> {
  const row = prepared.rows[0];
  const payment = (await allPayments(mux, {}))[0];
  if (row === undefined || payment === undefined) throw new DemoError("There are no records to ask for: run scripts/demo/run.ts first.");
  const asks = [
    { what: "the customer", path: `/customers/${row.customer.id}` },
    { what: "the customer's balances", path: `/customers/${row.customer.id}/balances` },
    { what: "the payment", path: `/payments/${payment.id}` },
    { what: "the vault's balances", path: `/vaults/${prepared.vault.id}/balances` },
  ];
  const lines: string[] = [];
  for (const ask of asks) {
    const own = await status(mux, ask.path);
    if (own !== 200) throw new DemoError(`The first tenant cannot read ${ask.what} (${own}): the isolation check would prove nothing.`);
    const theirs = await status(other, ask.path);
    log(`GET ${ask.path}  first tenant ${own}, second tenant ${theirs}`);
    if (theirs !== 404) throw new DemoError(`The second tenant got ${theirs}, not 404, asking for ${ask.what} of the first.`);
    lines.push(`GET ${ask.path}: ${own} for the owner, ${theirs} for the second tenant`);
  }
  const customers = await other.customers.list({ limit: 100 }).page();
  const theirPayments = await allPayments(other, {});
  if (customers.data.length > 0 || theirPayments.length > 0) {
    throw new DemoError(
      `The second tenant lists ${customers.data.length} customers and ${theirPayments.length} payments of its own; the first tenant's data must not show.`,
    );
  }
  lines.push("the second tenant's own lists of customers and payments are empty");
  return { name: "isolation", lines };
}
