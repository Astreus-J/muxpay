#!/usr/bin/env node
// I-06 (VF-51): how the public RPC judges a cursor and a start ledger at the edge of its retention window.
// Read-only. No keys. Testnet only. About 20 calls.
//
//   node scripts/spikes/i06-window-edge.mjs
import { Asset } from "@stellar/stellar-sdk";

const RPC = process.argv.includes("--rpc") ? process.argv[process.argv.indexOf("--rpc") + 1] : "https://soroban-testnet.stellar.org";
if (!/testnet/.test(RPC)) throw new Error("Refusing to run against a non-testnet RPC.");
const PASSPHRASE = "Test SDF Network ; September 2015";

let calls = 0;
async function rpc(method, params) {
  calls++;
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: calls, method, params }),
  });
  return response.json();
}

/** The end of `ledger` in the node's own cursor form. */
const endOf = (ledger) => `${((BigInt(ledger) << 32n) | 0xffff_ffffn).toString().padStart(19, "0")}-4294967295`;
const filters = [{ type: "contract", contractIds: [Asset.native().contractId(PASSPHRASE)], topics: [["AAAADwAAAAh0cmFuc2Zlcg==", "*", "*", "**"]] }];
const outcome = (response) => (response.error ? `ERROR ${response.error.code} ${response.error.message.slice(0, 80)}` : "ok");

// The window moves one ledger every five seconds or so: read it right before each probe, and repeat.
for (let round = 1; round <= 3; round++) {
  const oldest = (await rpc("getHealth")).result.oldestLedger;
  console.log(`round ${round}: the node's oldest ledger is O = ${oldest}`);
  // A cursor that ends ledger L makes the next request start at L + 1.
  for (const [label, ledger] of [
    ["endOf(O)   (needs O+1)", oldest],
    ["endOf(O-1) (needs O)  ", oldest - 1],
    ["endOf(O-2) (needs O-1)", oldest - 2],
  ]) {
    const response = await rpc("getEvents", { filters, pagination: { cursor: endOf(ledger), limit: 1 } });
    console.log(`  cursor ${label}: ${outcome(response)}`);
  }
  for (const [label, startLedger] of [
    ["O  ", oldest],
    ["O-1", oldest - 1],
  ]) {
    const response = await rpc("getEvents", { filters, startLedger, endLedger: startLedger + 2, pagination: { limit: 1 } });
    console.log(`  startLedger = ${label}: ${outcome(response)}`);
  }
}
console.log(`${calls} calls`);
