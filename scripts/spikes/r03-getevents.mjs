#!/usr/bin/env node
// Spike R-03 / experiments E-03 and E-05: what the indexer can rely on from RPC getEvents.
// Read-only. No keys. Works against any public RPC.
//
//   node scripts/spikes/r03-getevents.mjs --rpc https://soroban-testnet.stellar.org --ledgers 3000
//   node scripts/spikes/r03-getevents.mjs --rpc https://mainnet.sorobanrpc.com --ledgers 720 --contract C...
//
// Checks: (1) ordering and uniqueness across pages, (2) lossless resume from a saved cursor,
// (3) getHealth retention window, (4) behaviour outside the window, (5) re-read stability,
// (6) event volume per ledger. Prints one JSON summary at the end.
import { xdr } from "@stellar/stellar-sdk";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const RPC = arg("rpc", "https://soroban-testnet.stellar.org");
const LEDGERS = Number(arg("ledgers", "2000"));
const CONTRACT = arg("contract", ""); // optional: restrict to one contract
const PAGE = Number(arg("page", "1000"));
const TRANSFER = xdr.ScVal.scvSymbol("transfer").toXDR("base64");

let calls = 0;
async function rpc(method, params) {
  calls++;
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: calls, method, params }),
  });
  const j = await r.json();
  return j; // keep {result} or {error} to inspect error shapes
}
const filters = () => [{ type: "contract", ...(CONTRACT ? { contractIds: [CONTRACT] } : {}), topics: [[TRANSFER, "**"]] }];

async function pageAll(startLedger, endLedger, limit = PAGE) {
  const events = [];
  let cursor;
  let pages = 0;
  for (;;) {
    const params = cursor ? { filters: filters(), pagination: { cursor, limit } } : { startLedger, endLedger, filters: filters(), pagination: { limit } };
    const j = await rpc("getEvents", params);
    if (j.error) throw new Error(`getEvents error ${JSON.stringify(j.error)}`);
    pages++;
    // endLedger is EXCLUSIVE. With a cursor the RPC refuses endLedger and reads on to the tip, so the client bounds the read.
    const inside = j.result.events.filter((e) => e.ledger < endLedger);
    events.push(...inside);
    if (j.result.events.length < limit || inside.length < j.result.events.length) return { events, pages, last: j.result };
    cursor = j.result.cursor;
  }
}

const out = { rpc: RPC, contract: CONTRACT || "(all contracts)" };

// (3) health
const health = (await rpc("getHealth")).result;
out.health = health;
out.secondsPerLedger = (health.latestLedgerCloseTime - health.oldestLedgerCloseTime) / (health.latestLedger - health.oldestLedger);
const latest = health.latestLedger;
const start = latest - LEDGERS - 20,
  end = latest - 20; // stay 20 ledgers behind the tip

// (1) ordering and uniqueness
const t0 = Date.now();
const full = await pageAll(start, end);
out.window = { startLedger: start, endLedger: end, ledgers: end - start, pages: full.pages, events: full.events.length, ms: Date.now() - t0 };
const ids = full.events.map((e) => e.id);
out.ordering = {
  uniqueIds: new Set(ids).size === ids.length,
  idsStrictlyIncreasing: ids.every((id, i) => i === 0 || id > ids[i - 1]),
  ledgersNonDecreasing: full.events.every((e, i) => i === 0 || e.ledger >= full.events[i - 1].ledger),
  idFormat: ids[0],
  eventsBeyondLatestLedger: full.events.filter((e) => e.ledger > full.last.latestLedger).length,
};
// id = TOID(ledger, tx index, op index) + "-" + event index: check the ledger is encoded in the id
out.ordering.idEncodesLedger = full.events.slice(0, 50).every((e) => Number(BigInt(e.id.split("-")[0]) >> 32n) === e.ledger);

// (2) lossless resume: page 1 (small), "restart", resume from its cursor, compare with the single pass
const SMALL = Math.max(10, Math.min(100, Math.floor(full.events.length / 5) || 10));
const p1 = await rpc("getEvents", { startLedger: start, endLedger: end, filters: filters(), pagination: { limit: SMALL } });
let resumed = [...p1.result.events],
  cursor = p1.result.cursor,
  resumes = 0;
while (cursor && resumed.length < full.events.length + SMALL) {
  const j = await rpc("getEvents", { filters: filters(), pagination: { cursor, limit: SMALL } });
  if (j.error) {
    out.resumeError = j.error;
    break;
  }
  resumes++;
  const ev = j.result.events;
  // cursor resumes may walk past `endLedger`; keep only events inside the window
  const inside = ev.filter((e) => e.ledger < end);
  resumed.push(...inside);
  if (ev.length < SMALL || inside.length < ev.length) break;
  cursor = j.result.cursor;
}
out.resume = {
  pageLimit: SMALL,
  resumesFromCursor: resumes,
  eventsViaResume: resumed.length,
  eventsSinglePass: full.events.length,
  identicalIdSequence: JSON.stringify(resumed.map((e) => e.id)) === JSON.stringify(ids),
  cursorEqualsLastEventId: p1.result.events.length ? p1.result.cursor === p1.result.events.at(-1).id : null,
};

// (5) re-read stability: same range again now; compare ids, tx hashes and values
const again = await pageAll(start, end);
const sig = (e) => `${e.id}|${e.txHash}|${e.value}`;
out.stability = {
  sameEventCount: again.events.length === full.events.length,
  identicalContent: JSON.stringify(again.events.map(sig)) === JSON.stringify(full.events.map(sig)),
};

// (4) outside the window
const below = await rpc("getEvents", { startLedger: health.oldestLedger - 10, filters: filters(), pagination: { limit: 1 } });
const above = await rpc("getEvents", { startLedger: latest + 1000, filters: filters(), pagination: { limit: 1 } });
const zero = await rpc("getEvents", { startLedger: 0, filters: filters(), pagination: { limit: 1 } });
out.outsideWindow = { belowOldest: below.error ?? "ok", aboveLatest: above.error ?? "ok", startLedgerZero: zero.error ?? "ok" };

// (6) volume
const perLedger = new Map();
for (const e of full.events) perLedger.set(e.ledger, (perLedger.get(e.ledger) ?? 0) + 1);
const counts = [...perLedger.values()].sort((a, b) => a - b);
const q = (p) => (counts.length ? counts[Math.min(counts.length - 1, Math.floor(p * counts.length))] : 0);
out.volume = {
  transferEvents: full.events.length,
  ledgers: end - start,
  eventsPerLedgerAvg: +(full.events.length / (end - start)).toFixed(3),
  ledgersWithEvents: perLedger.size,
  perLedgerWhenNonEmpty: { p50: q(0.5), p95: q(0.95), max: counts.at(-1) ?? 0 },
  eventsPerHourAvg: Math.round((full.events.length / (end - start)) * (3600 / out.secondsPerLedger)),
};
// (7) shapes: plain i128 value versus map {amount, to_muxed_id}; number of topics
const shapes = {},
  topicCounts = {};
for (const e of full.events) {
  const kind = xdr.ScVal.fromXDR(e.value, "base64").type;
  shapes[kind] = (shapes[kind] ?? 0) + 1;
  topicCounts[e.topic.length] = (topicCounts[e.topic.length] ?? 0) + 1;
}
out.shapes = { valueKinds: shapes, topicCounts };
out.rpcCalls = calls;
console.log(JSON.stringify(out, null, 2));
