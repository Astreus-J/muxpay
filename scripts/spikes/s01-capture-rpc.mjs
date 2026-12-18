#!/usr/bin/env node
// S-01: capture REAL JSON-RPC responses (and the real error bodies) from the public testnet RPC, to use as
// fixtures for the RPC client. Read-only, no keys, testnet only.
//
//   node scripts/spikes/s01-capture-rpc.mjs --out packages/stellar/fixtures/rpc-responses-testnet.json
//
// Everything under `results` and `errors` is exactly what the server returned, as the full JSON-RPC body.
import { writeFileSync } from "node:fs";
import { Address, Asset, Networks, xdr } from "@stellar/stellar-sdk";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const RPC = arg("rpc", "https://soroban-testnet.stellar.org");
const OUT = arg("out", "");
if (!/testnet/.test(RPC)) throw new Error("Refusing to capture from a non-testnet RPC.");

let calls = 0;
async function raw(method, params) {
  calls++;
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: calls, method, params }),
  });
  return { httpStatus: r.status, body: await r.json() };
}

const health = await raw("getHealth");
const latest = health.body.result.latestLedger;
const oldest = health.body.result.oldestLedger;

// The instance entry of the native asset's Stellar Asset Contract: a ledger entry that always exists.
const contractId = Asset.native().contractId(Networks.TESTNET);
const key = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: new Address(contractId).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
  }),
).toXDR("base64");

const results = {
  getHealth: health,
  getLatestLedger: await raw("getLatestLedger"),
  getVersionInfo: await raw("getVersionInfo"),
  getLedgerEntries: await raw("getLedgerEntries", { keys: [key] }),
  getEvents: await raw("getEvents", {
    startLedger: latest - 200,
    endLedger: latest - 100,
    filters: [{ type: "contract", contractIds: [contractId] }],
    pagination: { limit: 2 },
  }),
};
const errors = {
  startLedgerBelowWindow: await raw("getEvents", { startLedger: oldest - 10, filters: [], pagination: { limit: 1 } }),
  startLedgerAboveTip: await raw("getEvents", { startLedger: latest + 100000, filters: [], pagination: { limit: 1 } }),
  cursorWithRange: await raw("getEvents", { startLedger: latest - 10, filters: [], pagination: { cursor: "0000000000000000001-0000000000", limit: 1 } }),
  malformedCursor: await raw("getEvents", { filters: [], pagination: { cursor: "nope", limit: 1 } }),
  limitTooLarge: await raw("getEvents", { startLedger: latest - 10, filters: [], pagination: { limit: 10001 } }),
  unknownMethod: await raw("noSuchMethod"),
};

const out = {
  note: "Testnet only. Full JSON-RPC bodies captured by scripts/spikes/s01-capture-rpc.mjs (S-01). Untouched.",
  network: "testnet",
  rpc: RPC,
  capturedAtLedger: latest,
  nativeSacContractId: contractId,
  ledgerEntryKey: key,
  results,
  errors,
};
for (const [k, v] of Object.entries({ ...results, ...errors }))
  console.log(k.padEnd(24), v.httpStatus, v.body.error ? JSON.stringify(v.body.error).slice(0, 120) : `result keys: ${Object.keys(v.body.result).join(",")}`);
if (OUT) {
  writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`wrote ${OUT} (${calls} read-only calls)`);
}
