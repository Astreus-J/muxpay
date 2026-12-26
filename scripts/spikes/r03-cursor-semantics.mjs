#!/usr/bin/env node
// Spike R-03 / experiment E-03, part 2: precise cursor and parameter semantics of RPC getEvents.
// Read-only, no keys, no demo state needed: it queries a contract that never has events.
//   node scripts/spikes/r03-cursor-semantics.mjs [--rpc https://soroban-testnet.stellar.org]
import { StrKey, xdr } from "@stellar/stellar-sdk";

const i = process.argv.indexOf("--rpc");
const RPC = i > 0 ? process.argv[i + 1] : "https://soroban-testnet.stellar.org";
const TRANSFER = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
const QUIET = StrKey.encodeContract(new Uint8Array(32)); // C-address of 32 zero bytes: valid, no events
const rpc = async (method, params) =>
  await (
    await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
  ).json();
const ledgerOf = (cursor) => Number(BigInt(cursor.split("-")[0]) >> 32n);
const f = [{ type: "contract", contractIds: [QUIET], topics: [[TRANSFER, "**"]] }];
const health = (await rpc("getHealth")).result;
const res = {};

const empty = (await rpc("getEvents", { startLedger: health.latestLedger - 50, filters: f, pagination: { limit: 100 } })).result;
res.emptyPage = {
  events: empty.events.length,
  cursor: empty.cursor,
  cursorLedger: ledgerOf(empty.cursor),
  responseLatestLedger: empty.latestLedger,
  cursorIsAtTip: ledgerOf(empty.cursor) === empty.latestLedger,
};

const again = await rpc("getEvents", { filters: f, pagination: { cursor: empty.cursor, limit: 100 } });
res.resumeFromEmptyPageCursor = again.error ?? { events: again.result.events.length, cursorLedger: ledgerOf(again.result.cursor) };

const bounded = (await rpc("getEvents", { startLedger: health.latestLedger - 50, endLedger: health.latestLedger - 40, filters: f, pagination: { limit: 100 } }))
  .result;
res.boundedRangeEmpty = { cursorLedger: ledgerOf(bounded.cursor), endLedger: health.latestLedger - 40 };

const combos = {
  cursorPlusStartLedger: { startLedger: health.latestLedger - 50, filters: f, pagination: { cursor: empty.cursor, limit: 1 } },
  cursorPlusEndLedger: { endLedger: health.latestLedger, filters: f, pagination: { cursor: empty.cursor, limit: 1 } },
  badCursor: { filters: f, pagination: { cursor: "garbage", limit: 1 } },
  limitAbove10000: { startLedger: health.latestLedger - 5, filters: f, pagination: { limit: 10001 } },
  noRangeNoCursor: { filters: f, pagination: { limit: 1 } },
  sixFilters: { startLedger: health.latestLedger - 5, filters: Array(6).fill(f[0]), pagination: { limit: 1 } },
  sixContractIds: { startLedger: health.latestLedger - 5, filters: [{ type: "contract", contractIds: Array(6).fill(QUIET) }], pagination: { limit: 1 } },
};
res.rejections = {};
for (const [k, p] of Object.entries(combos)) {
  const r = await rpc("getEvents", p);
  res.rejections[k] = r.error ? { code: r.error.code, message: r.error.message, data: r.error.data } : "accepted";
}
// endLedger: inclusive or exclusive? Use a busy ledger from a broad transfer filter.
const broad = [{ type: "contract", topics: [[TRANSFER, "**"]] }];
const probe = (
  await rpc("getEvents", { startLedger: health.latestLedger - 200, endLedger: health.latestLedger - 100, filters: broad, pagination: { limit: 200 } })
).result;
const L = probe.events[0]?.ledger;
const ledgersOf = async (s, e) => {
  const r = await rpc("getEvents", { startLedger: s, endLedger: e, filters: broad, pagination: { limit: 10000 } });
  return r.error ? r.error : [...new Set(r.result.events.map((x) => x.ledger))];
};
res.endLedger = L
  ? {
      ledgerUnderTest: L,
      startL_endLplus1: await ledgersOf(L, L + 1), // exclusive end => only [L]
      startL_endL: await ledgersOf(L, L), // exclusive end => empty or error
      startL_endLplus2: await ledgersOf(L, L + 2), // => [L, L+1] at most
    }
  : "no events found to test";
// A cursor that points outside the retention window (the real "indexer was down for a long time" case).
const idAt = (ledger) => `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-0000000000`;
const curOut = async (ledger) => {
  const r = await rpc("getEvents", { filters: f, pagination: { cursor: idAt(ledger), limit: 5 } });
  return r.error
    ? { code: r.error.code, message: r.error.message, data: r.error.data }
    : { events: r.result.events.length, cursorLedger: ledgerOf(r.result.cursor), oldestLedger: r.result.oldestLedger };
};
res.cursorOutsideWindow = {
  oldestLedger: health.oldestLedger,
  belowOldestBy1000: await curOut(health.oldestLedger - 1000),
  justBelowOldest: await curOut(health.oldestLedger - 1),
  atOldestPlus5: await curOut(health.oldestLedger + 5),
  aboveLatestBy1000: await curOut(health.latestLedger + 1000),
};
const a5 = res.cursorOutsideWindow.atOldestPlus5;
if (a5.cursorLedger) a5.scanSpanLedgers = a5.cursorLedger - (health.oldestLedger + 5); // how far one empty call advances the cursor
console.log(JSON.stringify({ rpc: RPC, health, ...res }, null, 2));
