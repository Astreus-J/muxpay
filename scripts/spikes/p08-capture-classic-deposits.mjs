#!/usr/bin/env node
// P-08 / experiment E-06: what a CLASSIC payment to an M address or with a memo looks like as a SAC event (CAP-67).
// Read-only. No keys, nothing is sent. Testnet only: refuses any other RPC so no third-party mainnet data lands here.
//
//   node scripts/spikes/p08-capture-classic-deposits.mjs --out packages/stellar/fixtures/classic-deposit-events-testnet.json
//
// It scans a recent window for `transfer` events whose destination is a classic account (`G...`), reads the transaction
// that produced the first few of each kind of `to_muxed_id` (u64, string, bytes, or none) and keeps one event of every
// class in WANTED together with the facts of its transaction: the memo, the operation, and whether its destination was
// an `M...` address. A class the scan does not meet is looked for among the events of an earlier capture (`--from-fixture`).
// Events are kept exactly as the RPC returned them.
import { readFileSync, writeFileSync } from "node:fs";
import { Address, Networks, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

const arg = (key, fallback) => {
  const at = process.argv.indexOf(`--${key}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const RPC = arg("rpc", "https://soroban-testnet.stellar.org");
const OUT = arg("out", "");
const PER_KIND = Number(arg("per-kind", "2"));
const WINDOW = Number(arg("window", "8000")); // under the 10,000-ledger scan limit (VF-29)
const MAX_PAGES = Number(arg("max-pages", "60"));
// A class that never turns up (MEMO_RETURN, as rare as it is) must not make the scan read every transaction of its id kind.
// A u64 id is most events and the case worth finding (a memo next to an M address) is among them, so it gets a longer rope.
const MAX_LOOKUPS = { u64: Number(arg("max-lookups-u64", "300")), string: 40, bytes: 40, none: 60 };
const FIXTURE = arg("from-fixture", ""); // events captured earlier (S-03), looked at for the classes the scan did not meet
const BACK = Number(arg("back", "0")); // ledgers to move the window back from the tip, to look further into the past
if (!/testnet/.test(RPC)) throw new Error("Refusing to capture from a non-testnet RPC.");

let calls = 0;
async function call(method, params) {
  calls += 1;
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: calls, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

const health = await call("getHealth");
const end = health.latestLedger - 20 - BACK;
const start = end - WINDOW;

/** Reads a `transfer` event: who it went to and what its `to_muxed_id` is, if it has one. */
function describe(event) {
  const topics = event.topic.map((t) => xdr.ScVal.fromXdr(t, "base64"));
  // SDK 17 unions expose their fields as properties (`sym`, `map`, `u64`...), not as methods.
  if (topics[0]?.type !== "scvSymbol" || topics[0].sym.toString() !== "transfer") return null;
  const to = topics[2];
  if (to?.type !== "scvAddress") return null;
  const destination = Address.fromScVal(to).toString();
  const value = xdr.ScVal.fromXdr(event.value, "base64");
  if (value.type !== "scvMap") return { destination, idKind: "none" };
  const entry = (value.map ?? []).find((m) => m.key.type === "scvSymbol" && m.key.sym.toString() === "to_muxed_id");
  if (entry === undefined) return { destination, idKind: "none" };
  const id = entry.val;
  const kind = { scvU64: "u64", scvString: "string", scvBytes: "bytes" }[id.type] ?? id.type;
  const shown = kind === "u64" ? id.u64.toString() : kind === "string" ? id.str.toString() : Buffer.from(id.bytes.value).toString("hex");
  return { destination, idKind: kind, id: shown };
}

/** The facts of a transaction that matter to a deposit: its memo and the destination of the operation that made the event. */
async function transactionFacts(event) {
  const tx = await call("getTransaction", { hash: event.txHash });
  if (tx.status !== "SUCCESS") return null;
  let parsed = TransactionBuilder.fromXDR(tx.envelopeXdr, Networks.TESTNET);
  if (parsed.innerTransaction !== undefined) parsed = parsed.innerTransaction;
  const memo = parsed.memo;
  const memoType = memo.type; // none, id, text, hash, return
  // `id` is a decimal string, `text` is bytes in SDK 17 (a memo text is up to 28 bytes, not always UTF-8), `hash` and `return` are bytes.
  const raw = memo.value;
  const memoValue =
    memoType === "none"
      ? null
      : raw instanceof Uint8Array
        ? memoType === "text"
          ? Buffer.from(raw).toString("utf8")
          : Buffer.from(raw).toString("hex")
        : String(raw);
  const memoHex = raw instanceof Uint8Array ? Buffer.from(raw).toString("hex") : null;
  const operations = parsed.operations.map((op, index) => ({
    index,
    type: op.type,
    // `destination` is an `M...` string when the operation names a muxed account, a `G...` otherwise.
    destination: op.destination ?? null,
    destinationIsMuxed: typeof op.destination === "string" && op.destination.startsWith("M"),
  }));
  return { memoType, memoValue, memoHex, operationCount: operations.length, operations };
}

// The classes a deposit can fall into (CAP-67): what the event carries, and where it came from in the transaction.
const WANTED = [
  "none | memo none | destination G | payment", // the control: a classic payment with nothing to attribute it by
  "u64 | memo none | destination M | payment",
  "u64 | memo id | destination G | payment",
  "string | memo text | destination G | payment",
  "bytes | memo hash | destination G | payment",
  "bytes | memo return | destination G | payment",
  "u64 | memo text | destination M | payment", // both set: which one wins (CAP-67: the muxed id)
  "u64 | memo id | destination M | payment",
  "bytes | memo hash | destination G | createAccount", // other operations that forward the memo
  "u64 | memo none | destination G | invokeHostFunction", // a contract call whose transfer went to a G with an id (its arguments are not decoded here)
];
const topic = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
const samples = {};
const classes = new Map(); // every class met, with how many events
let scanned = 0;
let toAccount = 0;
let undecodable = 0;
const lookups = {};
let cursor;
for (let page = 0; page < MAX_PAGES; page += 1) {
  const params = cursor
    ? { filters: [{ type: "contract", topics: [[topic, "*", "*", "*"]] }], pagination: { cursor, limit: 1000 } }
    : { startLedger: start, endLedger: end, filters: [{ type: "contract", topics: [[topic, "*", "*", "*"]] }], pagination: { limit: 1000 } };
  const result = await call("getEvents", params);
  for (const event of result.events) {
    if (event.ledger >= end) continue;
    scanned += 1;
    let info;
    try {
      info = describe(event);
    } catch {
      undecodable += 1;
      continue;
    }
    if (info === null || !info.destination.startsWith("G")) continue;
    toAccount += 1;
    // The cheap check first: only look the transaction up for an event whose id kind could still fill a wanted class.
    const possible = WANTED.filter((w) => w.startsWith(`${info.idKind} |`) && (samples[w]?.length ?? 0) < PER_KIND);
    if (possible.length === 0 || (lookups[info.idKind] ?? 0) >= (MAX_LOOKUPS[info.idKind] ?? 0)) continue;
    lookups[info.idKind] = (lookups[info.idKind] ?? 0) + 1;
    const facts = await transactionFacts(event).catch(() => null);
    if (facts === null) continue;
    const operation = facts.operations[event.operationIndex ?? 0] ?? null;
    const klass = `${info.idKind} | memo ${facts.memoType} | destination ${operation?.destinationIsMuxed ? "M" : "G"} | ${operation?.type ?? "?"}`;
    classes.set(klass, (classes.get(klass) ?? 0) + 1);
    if (!WANTED.includes(klass) || (samples[klass]?.length ?? 0) >= PER_KIND) continue;
    (samples[klass] ??= []).push({
      event,
      destination: info.destination,
      toMuxedId: info.id ?? null,
      operationIndex: event.operationIndex ?? null,
      transaction: facts,
    });
  }
  cursor = result.cursor;
  if (result.events.length < 1000) break;
  if (WANTED.every((w) => (samples[w]?.length ?? 0) >= PER_KIND)) break;
}

// A class the scan did not meet may be among the events kept by an earlier capture (S-03). Their transactions are read
// again here, so they are checked against the chain and not taken on trust; one that has left the retention window is
// reported as such and not kept.
const fromFixture = [];
if (FIXTURE && WANTED.some((w) => (samples[w]?.length ?? 0) === 0)) {
  const earlier = Object.values(JSON.parse(readFileSync(FIXTURE, "utf8")).cases).flatMap((shapes) => Object.values(shapes).flat());
  for (const event of earlier) {
    let info;
    try {
      info = describe(event);
    } catch {
      continue;
    }
    if (info === null || !info.destination.startsWith("G") || info.idKind === "none") continue;
    const open = WANTED.filter((w) => w.startsWith(`${info.idKind} |`) && (samples[w]?.length ?? 0) < PER_KIND);
    if (open.length === 0) continue;
    const facts = await transactionFacts(event).catch((error) => {
      fromFixture.push({ eventId: event.id, lookup: `failed: ${String(error).slice(0, 80)}` });
      return null;
    });
    if (facts === null) continue;
    const operation = facts.operations[event.operationIndex ?? 0] ?? null;
    const klass = `${info.idKind} | memo ${facts.memoType} | destination ${operation?.destinationIsMuxed ? "M" : "G"} | ${operation?.type ?? "?"}`;
    if (!WANTED.includes(klass) || (samples[klass]?.length ?? 0) >= PER_KIND) continue;
    (samples[klass] ??= []).push({
      source: "s03-fixture",
      event,
      destination: info.destination,
      toMuxedId: info.id ?? null,
      operationIndex: event.operationIndex ?? null,
      transaction: facts,
    });
  }
}
const missing = WANTED.filter((w) => (samples[w]?.length ?? 0) === 0);

const document = {
  note: "Testnet only. Raw RPC getEvents entries of classic payments, captured read-only by scripts/spikes/p08-capture-classic-deposits.mjs (P-08, E-06), each with the facts of its transaction read through getTransaction. Events are untouched.",
  network: "testnet",
  rpc: RPC,
  capturedAtLedger: health.latestLedger,
  window: { startLedger: start, endLedger: end },
  scanned: { transferEvents: scanned, toClassicAccount: toAccount, undecodable, transactionLookups: lookups },
  classesSeen: Object.fromEntries([...classes.entries()].sort()),
  missing,
  fixtureLookups: fromFixture,
  samples,
};
const text = `${JSON.stringify(document, null, 2)}\n`;
if (OUT) writeFileSync(OUT, text);
console.log(
  JSON.stringify(
    {
      calls,
      scanned,
      toAccount,
      undecodable,
      classesSeen: document.classesSeen,
      found: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, v.length])),
      missing,
    },
    null,
    2,
  ),
);
