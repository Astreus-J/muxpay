#!/usr/bin/env node
// I-07 (VF-50): how the public RPC treats a bounded ledger range, a cursor we build, and a ledger past the tip.
// Read-only. No keys. Testnet only. About 10 calls.
//
//   node scripts/spikes/i07-bounded-ranges.mjs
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

const ledgerOf = (id) => Number(BigInt(id.split("-")[0]) >> 32n);
/** The end of `ledger` in the node's own cursor form: low 32 bits set in the TOID, index 4294967295. */
const endOf = (ledger) => `${((BigInt(ledger) << 32n) | 0xffff_ffffn).toString().padStart(19, "0")}-4294967295`;
const filters = [{ type: "contract", contractIds: [Asset.native().contractId(PASSPHRASE)], topics: [["AAAADwAAAAh0cmFuc2Zlcg==", "*", "*", "**"]] }];

function show(label, response) {
  if (response.error) return console.log(`${label}: ERROR ${response.error.code} ${response.error.message.slice(0, 160)}`);
  const r = response.result;
  console.log(
    `${label}: ${JSON.stringify({
      events: r.events.length,
      cursor: r.cursor,
      cursorLedger: ledgerOf(r.cursor),
      firstEventLedger: r.events[0]?.ledger ?? null,
      lastEventLedger: r.events.at(-1)?.ledger ?? null,
      latestLedger: r.latestLedger,
    })}`,
  );
}

const health = (await rpc("getHealth")).result;
const latest = health.latestLedger;
const A = latest - 300;
console.log(`latest ${latest}, oldest ${health.oldestLedger}, A = latest - 300 = ${A}`);

// (1) a bounded range that does not fill the page: the cursor is the end of the last ledger scanned (E - 1)
show("[A, A+20) limit 1000   ", await rpc("getEvents", { startLedger: A, endLedger: A + 20, filters, pagination: { limit: 1000 } }));
show("[A, A+20) limit 2      ", await rpc("getEvents", { startLedger: A, endLedger: A + 20, filters, pagination: { limit: 2 } }));
// (2) endLedger past the tip is accepted and behaves like the tip
show("[tip-5, tip+1)         ", await rpc("getEvents", { startLedger: latest - 5, endLedger: latest + 1, filters, pagination: { limit: 1000 } }));
show("[tip-5, tip+1000)      ", await rpc("getEvents", { startLedger: latest - 5, endLedger: latest + 1000, filters, pagination: { limit: 1000 } }));
// (3) startLedger past the tip is the same error as a retention gap
show("start = tip+10         ", await rpc("getEvents", { startLedger: latest + 10, endLedger: latest + 20, filters, pagination: { limit: 10 } }));
// (4) a cursor built from a ledger number is accepted and resumes after that ledger
show("cursor endOf(A+5)      ", await rpc("getEvents", { filters, pagination: { cursor: endOf(A + 5), limit: 3 } }));
show("cursor endOf(A)        ", await rpc("getEvents", { filters, pagination: { cursor: endOf(A), limit: 3 } }));
console.log(`built cursor for ledger 6307835: ${endOf(6_307_835)} (the node returned 0027091949328531455-4294967295 for it in VF-49)`);
console.log(`${calls} calls`);
