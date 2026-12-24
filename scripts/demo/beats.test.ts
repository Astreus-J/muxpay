import { StrKey } from "@stellar/stellar-sdk";
import { decodeWAddress, ledgerOfEventId } from "@muxpay/stellar";
import { describe, expect, it } from "vitest";
import {
  BEFORE_RESTART_AMOUNT,
  PLAIN_AMOUNT,
  UNISSUED_AMOUNT,
  WHILE_DOWN_AMOUNT,
  describeCounts,
  differences,
  isolationBeat,
  replayBeat,
  restartBeat,
  unattributedBeat,
} from "./beats.ts";
import type { BeatDeps, Counts } from "./beats.ts";
import { endOfLedgerCursor } from "./database.ts";
import { CONFIG, FakeApi, FakeChain, FakeDatabase, FakeIndexer } from "./fake-api.testing.ts";
import type { FakeChainOptions, FakeIndexerOptions } from "./fake-api.testing.ts";
import { prepare, runScenario } from "./scenario.ts";

const VAULT = StrKey.encodeContract(Buffer.alloc(32, 9));
const config = { ...CONFIG, vaultContractId: VAULT };

/** The demo as it stands after scripts/demo/run.ts: three customers paid, and a fake indexer running. */
async function stack(options: { indexer?: FakeIndexerOptions; chain?: FakeChainOptions } = {}) {
  const api = new FakeApi();
  const indexer = new FakeIndexer(api, options.indexer);
  const db = new FakeDatabase(api, indexer);
  let clock = 0;
  const log: string[] = [];
  const sleeps: number[] = [];
  const healthy = new FakeChain(api, { indexer });
  const deps: BeatDeps = {
    chain: healthy,
    db,
    indexer,
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
    log: (line) => log.push(line),
    waitMs: 20_000,
    pollMs: 1000,
  };
  const mux = api.mux();
  const prepared = await prepare(mux, config, deps.log);
  await runScenario(mux, config, prepared, deps, { again: false });
  // What the test is about starts here: the demo above ran on a healthy stack.
  const chain = new FakeChain(api, { indexer, ...options.chain });
  sleeps.length = 0;
  return { api, indexer, chain, db, deps: { ...deps, chain }, mux, prepared, log, sleeps };
}

const unattributed = (api: FakeApi) => api.payments.filter((payment) => payment.status === "unattributed");

describe("the unattributed beat", () => {
  it("sends one transfer to the vault's plain address and one to an id it never issued, and finds both unattributed with no customer", async () => {
    const { api, chain, mux, prepared, deps } = await stack();
    const sentBefore = chain.paid.length;

    const result = await unattributedBeat(mux, config, prepared, deps, { again: false });

    const [plain, unissued] = chain.paid.slice(sentBefore);
    expect([plain?.payer, unissued?.payer]).toEqual(["GPAYER3", "GPAYER3"]);
    expect(plain?.destination).toBe(VAULT);
    expect(plain?.amount).toBe(PLAIN_AMOUNT);
    expect(unissued?.amount).toBe(UNISSUED_AMOUNT);
    const decoded = decodeWAddress(unissued?.destination ?? "");
    expect(decoded.contractId).toBe(VAULT);
    expect(api.destinations.map((destination) => destination.muxId)).not.toContain(decoded.id.toString());
    expect(decoded.id).toBeGreaterThan(1_000_000n);

    expect(unattributed(api)).toHaveLength(2);
    for (const payment of unattributed(api)) {
      expect(payment.customerId).toBeNull();
      expect(payment.destinationId).toBeNull();
    }
    expect(unattributed(api).map((payment) => payment.amount)).toEqual([PLAIN_AMOUNT.toString(), UNISSUED_AMOUNT.toString()]);
    expect(result.lines).toHaveLength(2);
  });

  it("picks an id the vault did not issue, even when the usual first one was", async () => {
    const { api, chain, mux, prepared, deps } = await stack();
    api.destinations.push({ id: "dst-x", customerId: "cus-x", vaultId: prepared.vault.id, muxId: "4000000000000", wAddress: "W-x", label: null });
    const sent = chain.paid.length;
    await unattributedBeat(mux, config, prepared, deps, { again: false });
    expect(decodeWAddress(chain.paid[sent + 1]?.destination ?? "").id).toBe(4_000_000_000_001n);
  });

  it("does not take a payment of another vault or asset for the transfers it sends", async () => {
    const { api, chain, mux, prepared, deps } = await stack();
    const base = { customerId: null, destinationId: null, from: null, txHash: "ee".repeat(32), ledger: 1, eventId: "1-1", occurredAt: "2026-12-24T00:00:00Z" };
    api.payments.push(
      { ...base, id: "p-other-vault", status: "unattributed", vaultId: "other-vault", assetId: prepared.asset.id, amount: PLAIN_AMOUNT.toString() },
      { ...base, id: "p-other-asset", status: "unattributed", vaultId: prepared.vault.id, assetId: "other-asset", amount: UNISSUED_AMOUNT.toString() },
    );
    const sent = chain.paid.length;
    await unattributedBeat(mux, config, prepared, deps, { again: false });
    expect(chain.paid.slice(sent).map((p) => p.amount)).toEqual([PLAIN_AMOUNT, UNISSUED_AMOUNT]);
  });

  it("does not send them again when they are recorded, and --again does", async () => {
    const { api, chain, mux, prepared, deps } = await stack();
    await unattributedBeat(mux, config, prepared, deps, { again: false });
    const sent = chain.paid.length;
    const result = await unattributedBeat(mux, config, prepared, deps, { again: false });
    expect(chain.paid).toHaveLength(sent);
    expect(unattributed(api)).toHaveLength(2);
    expect(result.lines.every((line) => line.includes("already recorded"))).toBe(true);

    await unattributedBeat(mux, config, prepared, deps, { again: true });
    expect(chain.paid).toHaveLength(sent + 2);
    expect(unattributed(api)).toHaveLength(4);
  });

  it("fails when a transfer nobody owns is booked as a customer's confirmed payment", async () => {
    const probe = await stack();
    const alice = probe.api.customers[0]?.id ?? "";
    const { mux, prepared, deps } = await stack({ chain: { claimUnknown: alice } });
    await expect(unattributedBeat(mux, config, prepared, deps, { again: false })).rejects.toThrow(
      /status is confirmed, not unattributed; attributed to .*but nobody owns that destination/,
    );
  });

  it("fails when the indexer records the amount wrongly", async () => {
    const { mux, prepared, deps } = await stack({ chain: { wrong: "amount" } });
    await expect(unattributedBeat(mux, config, prepared, deps, { again: true })).rejects.toThrow(/amount is 1/);
  });

  it("fails with a hint when the indexer reports nothing", async () => {
    const { mux, prepared, deps } = await stack({ chain: { indexerOff: true } });
    await expect(unattributedBeat(mux, config, prepared, deps, { again: true })).rejects.toThrow(/no payment for it/);
  });
});

describe("the restart beat", () => {
  it("makes a payment while the indexer is stopped and finds exactly two new payments, events, journals and four postings after it started again", async () => {
    const { api, chain, mux, prepared, deps, db, indexer } = await stack();
    const before = await db.counts();
    const sent = chain.paid.length;

    const result = await restartBeat(mux, config, prepared, deps, { again: false });

    const after = await db.counts();
    expect([after.rawEvents - before.rawEvents, after.payments - before.payments, after.journals - before.journals, after.postings - before.postings]).toEqual([
      2, 2, 2, 4,
    ]);
    expect(after.unattributed).toBe(before.unattributed);
    expect(indexer.starts).toHaveLength(1);
    expect(indexer.running).toBe(true);
    const [first, second] = chain.paid.slice(sent);
    expect([first?.amount, second?.amount]).toEqual([BEFORE_RESTART_AMOUNT, WHILE_DOWN_AMOUNT]);
    expect(api.payments.filter((payment) => payment.txHash === second?.txHash)).toHaveLength(1);
    expect(deps.log.length).toBeGreaterThan(0);
    expect(result.lines.join("\n")).toMatch(/two payments, nothing doubled/);
  });

  it("makes the second payment while the indexer is down: the order of stop, pay and start", async () => {
    const { mux, prepared, deps, indexer, chain } = await stack();
    const seen: string[] = [];
    const stop = indexer.stop.bind(indexer);
    const start = indexer.start.bind(indexer);
    indexer.stop = async () => {
      seen.push("stop");
      await stop();
    };
    indexer.start = async () => {
      seen.push("start");
      await start();
    };
    const pay = chain.pay.bind(chain);
    chain.pay = (input) => {
      seen.push(`pay ${input.amount === WHILE_DOWN_AMOUNT ? "while down" : "other"}${indexer.running ? " (running)" : " (stopped)"}`);
      return pay(input);
    };
    await restartBeat(mux, config, prepared, deps, { again: false });
    expect(seen).toEqual(["pay other (running)", "stop", "pay while down (stopped)", "start"]);
  });

  it("gives the indexer time to record the payment before it says the API has none", async () => {
    const { mux, prepared, deps, sleeps } = await stack();
    await restartBeat(mux, config, prepared, deps, { again: false });
    expect(sleeps).toEqual([2000]);
  });

  it("fails when the indexer books an earlier payment again on start, though each new payment is there once", async () => {
    const { mux, prepared, deps } = await stack({ indexer: { rebooksOldOnStart: true } });
    await expect(restartBeat(mux, config, prepared, deps, { again: false })).rejects.toThrow(/payments grew by 3, expected 2/);
  });

  it("fails when the stop command did not stop the indexer", async () => {
    const { mux, prepared, deps } = await stack({ indexer: { ignoresStop: true } });
    await expect(restartBeat(mux, config, prepared, deps, { again: false })).rejects.toThrow(/did not stop it/);
  });

  it("fails when the indexer books what it missed twice", async () => {
    const { mux, prepared, deps } = await stack({ indexer: { doublesBacklog: true } });
    await expect(restartBeat(mux, config, prepared, deps, { again: false })).rejects.toThrow(/payments grew by 3, expected 2/);
  });

  it("is skipped when the payment made while the indexer was down is already recorded, and --again repeats it", async () => {
    const { mux, prepared, deps, chain, indexer } = await stack();
    await restartBeat(mux, config, prepared, deps, { again: false });
    const sent = chain.paid.length;
    const skipped = await restartBeat(mux, config, prepared, deps, { again: false });
    expect(chain.paid).toHaveLength(sent);
    expect(indexer.starts).toHaveLength(1);
    expect(skipped.lines[0]).toMatch(/skipped/);
    await restartBeat(mux, config, prepared, deps, { again: true });
    expect(chain.paid).toHaveLength(sent + 2);
    expect(indexer.starts).toHaveLength(2);
  });
});

describe("the replay beat", () => {
  it("stops the indexer, moves its cursor to the ledger before the first payment, starts it, and finds every row and every payment as it was", async () => {
    const { api, mux, deps, db, indexer } = await stack();
    const first = Math.min(...api.payments.map((payment) => payment.ledger));
    const before = await db.counts();

    const result = await replayBeat(mux, deps, { fromLedger: undefined });

    expect(db.rewinds).toEqual([{ streamKey: "stellar:testnet:sac-events", ledger: first - 1 }]);
    expect(indexer.running).toBe(true);
    expect(indexer.starts).toHaveLength(1);
    expect(await db.counts()).toEqual(before);
    expect(result.lines.join("\n")).toMatch(/identical/);
  });

  it("starts from the ledger it is given", async () => {
    const { api, mux, deps, db } = await stack();
    const second = [...api.payments].sort((a, b) => a.ledger - b.ledger)[1]?.ledger ?? 0;
    await replayBeat(mux, deps, { fromLedger: second });
    expect(db.rewinds[0]?.ledger).toBe(second - 1);
  });

  it("fails when reading a range again books it again", async () => {
    const { mux, deps } = await stack({ indexer: { doublesOnReplay: true } });
    await expect(replayBeat(mux, deps, { fromLedger: undefined })).rejects.toThrow(/payments went from 3 to \d+/);
  });

  it("fails when reading a range again changes a payment even though every count is the same", async () => {
    const { mux, deps } = await stack({ indexer: { rewritesOnReplay: true } });
    await expect(replayBeat(mux, deps, { fromLedger: undefined })).rejects.toThrow(/the content of the payments changed/);
  });

  it("fails with a hint when the indexer never reads up to where it was", async () => {
    const { mux, deps } = await stack({ indexer: { staysBehind: true } });
    await expect(replayBeat(mux, deps, { fromLedger: undefined })).rejects.toThrow(/did not read up to ledger \d+ again within 20 s/);
  });

  it("explains a gap: the node no longer serves the ledgers", async () => {
    const { mux, deps } = await stack({ indexer: { gapAfterReplay: true } });
    await expect(replayBeat(mux, deps, { fromLedger: undefined })).rejects.toThrow(/reports a gap on stellar:testnet:sac-events.*--replay-from-ledger/);
  });

  it("refuses a start after the cursor, and an empty database, and a tenant without payments", async () => {
    const { mux, deps } = await stack();
    await expect(replayBeat(mux, deps, { fromLedger: 99_999_999 })).rejects.toThrow(/nothing to read again/);
    await expect(
      replayBeat(
        mux,
        {
          ...deps,
          db: { counts: () => deps.db.counts(), cursors: () => Promise.resolve([]), rewind: () => Promise.resolve(), close: () => Promise.resolve() },
        },
        { fromLedger: undefined },
      ),
    ).rejects.toThrow(/no indexer cursor/);
    const empty = new FakeApi();
    await expect(replayBeat(empty.mux(), deps, { fromLedger: undefined })).rejects.toThrow(/no payments to replay/);
  });
});

describe("the isolation beat", () => {
  it("shows the second tenant a 404 for the customer, its balances, the payment and the vault's balances, and empty lists", async () => {
    const { api, mux, prepared } = await stack();
    const log: string[] = [];
    const result = await isolationBeat(mux, api.mux(api.otherTenantKey), prepared, (line) => log.push(line));
    expect(result.lines.filter((line) => line.includes("404 for the second tenant"))).toHaveLength(4);
    expect(log.every((line) => line.includes("second tenant 404"))).toBe(true);
    expect(result.lines.at(-1)).toMatch(/empty/);
  });

  it("fails when the second tenant can read a record of the first", async () => {
    const { api, mux, prepared } = await stack();
    await expect(isolationBeat(mux, api.mux(), prepared, () => undefined)).rejects.toThrow(/second tenant got 200, not 404/);
  });

  it("fails when the first tenant cannot read its own record, because the check would prove nothing", async () => {
    const { api, mux, prepared } = await stack();
    await expect(isolationBeat(api.mux(api.otherTenantKey), mux, prepared, () => undefined)).rejects.toThrow();
  });

  it("asks for the scenario first when there is nothing to ask for", async () => {
    const empty = new FakeApi();
    const { prepared } = await stack();
    await expect(isolationBeat(empty.mux(), empty.mux(empty.otherTenantKey), prepared, () => undefined)).rejects.toThrow(/run scripts\/demo\/run.ts first/);
  });
});

describe("the counts", () => {
  const base: Counts = { rawEvents: 3, payments: 3, unattributed: 0, journals: 3, postings: 6, digest: "abc" };

  it("tells which field changed, and a changed digest", () => {
    expect(differences(base, base)).toEqual([]);
    expect(differences(base, { ...base, payments: 4, postings: 8 })).toEqual(["payments went from 3 to 4", "postings went from 6 to 8"]);
    expect(differences(base, { ...base, digest: "other" })).toEqual(["the content of the payments changed"]);
    expect(differences(base, { ...base, rawEvents: 4 })).toEqual(["rawEvents went from 3 to 4"]);
    expect(differences(base, { ...base, unattributed: 1 })).toEqual(["unattributed went from 0 to 1"]);
    expect(differences(base, { ...base, journals: 2 })).toEqual(["journals went from 3 to 2"]);
  });

  it("describes them for the output", () => {
    expect(describeCounts({ ...base, unattributed: 2 })).toBe("raw_events 3, payments 3 (2 unattributed), journals 3, postings 6");
  });
});

describe("the cursor the replay writes", () => {
  it("is the end of the ledger before: a read from it starts at the next ledger, in the shape the node uses", () => {
    const cursor = endOfLedgerCursor(6_417_044);
    expect(cursor).toMatch(/^\d{19}-4294967295$/);
    expect(ledgerOfEventId(cursor)).toBe(6_417_044);
    expect(cursor.slice(0, 19)).toBe(((6_417_044n << 32n) | 0xffff_ffffn).toString().padStart(19, "0"));
    expect(() => endOfLedgerCursor(-1)).toThrow(RangeError);
    expect(() => endOfLedgerCursor(2 ** 31)).toThrow(RangeError);
  });
});
