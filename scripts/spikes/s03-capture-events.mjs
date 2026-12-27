#!/usr/bin/env node
// S-03: capture REAL contract events from a public Stellar RPC to use as parser fixtures.
// Read-only. No keys. Testnet by default; refuses mainnet so no third-party mainnet data lands in the repository.
//
//   node scripts/spikes/s03-capture-events.mjs --out packages/stellar/fixtures/sac-events-testnet.json
//
// For each case it asks getEvents for one event topic symbol over a recent window and keeps the first
// events of each distinct shape, exactly as the RPC returned them (nothing is rewritten).
import { writeFileSync } from "node:fs";
import { xdr } from "@stellar/stellar-sdk";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const RPC = arg("rpc", "https://soroban-testnet.stellar.org");
const OUT = arg("out", "");
const PER_SHAPE = Number(arg("per-shape", "2"));
if (!/testnet/.test(RPC)) throw new Error("Refusing to capture from a non-testnet RPC.");

let calls = 0;
async function rpc(method, params) {
  calls++;
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: calls, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

const health = await rpc("getHealth");
const end = health.latestLedger - 20;
const start = end - 8000; // under the 10,000-ledger scan limit (VF-29)

// A shape is the topic types plus the value type (and the map keys for a map), read from the XDR the RPC
// gave us. Events with the same shape are interchangeable for a parser test, so we keep a few of each.
function shapeOf(e) {
  const topics = e.topic.map((t) => xdr.ScVal.fromXdr(t, "base64"));
  const value = xdr.ScVal.fromXdr(e.value, "base64");
  const valueShape =
    value.type === "scvMap"
      ? `scvMap{${(value.map ?? []).map((m) => `${m.key.type === "scvSymbol" ? m.key.sym.toString() : m.key.type}:${m.val.type}`).join(",")}}`
      : value.type;
  return `[${topics.map((t) => t.type.replace("scv", "")).join(",")}] -> ${valueShape}`;
}

const result = {
  note: "Testnet only. Raw RPC getEvents entries captured by scripts/spikes/s03-capture-events.mjs (S-03). Entries are untouched.",
  network: "testnet",
  rpc: RPC,
  capturedAtLedger: health.latestLedger,
  window: { startLedger: start, endLedger: end },
  cases: {},
};

for (const symbol of ["transfer", "mint", "burn", "clawback"]) {
  const topic = xdr.ScVal.scvSymbol(symbol).toXDR("base64");
  const seen = new Map();
  let cursor;
  for (let page = 0; page < 12; page++) {
    const params = cursor
      ? { filters: [{ type: "contract", topics: [[topic, "**"]] }], pagination: { cursor, limit: 1000 } }
      : { startLedger: start, endLedger: end, filters: [{ type: "contract", topics: [[topic, "**"]] }], pagination: { limit: 1000 } };
    const res = await rpc("getEvents", params);
    for (const e of res.events) {
      if (e.ledger >= end) continue;
      let shape;
      try {
        shape = shapeOf(e);
      } catch {
        shape = "undecodable (SDK could not parse the XDR)";
      }
      const list = seen.get(shape) ?? [];
      if (list.length < PER_SHAPE) {
        list.push(e);
        seen.set(shape, list);
      }
    }
    if (res.events.length < 1000 || res.events.some((e) => e.ledger >= end)) break;
    cursor = res.cursor;
  }
  result.cases[symbol] = Object.fromEntries(seen);
  console.log(`${symbol}: ${[...seen].map(([s, l]) => `${s} x${l.length}`).join(" | ") || "none"}`);
}
console.log(
  `rpc calls: ${calls}; event keys: ${Object.keys(Object.values(Object.values(result.cases).find((c) => Object.keys(c).length) ?? {})[0]?.[0] ?? {}).join(",")}`,
);
if (OUT) {
  writeFileSync(OUT, JSON.stringify(result, null, 2) + "\n");
  console.log(`wrote ${OUT}`);
}
