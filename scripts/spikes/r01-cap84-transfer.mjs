#!/usr/bin/env node
// Spike R-01 / experiment E-01: pay a CAP-84 muxed contract address (W...) with a SAC transfer on
// testnet, then read the resulting event back through RPC getEvents.
// Requires: scripts/testnet-setup.sh run, a deployed vault (DEMO_VAULT_ID in .env.demo), @stellar/stellar-sdk >= 17.3.
// Testnet only. The payer secret is read from the Stellar CLI keystore, kept in memory, never printed.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Asset, Keypair, Networks, TransactionBuilder, rpc, scValToNative, xdr, encodeMuxedContractAddress, StrKey } from "@stellar/stellar-sdk";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const env = Object.fromEntries(
  readFileSync(resolve(root, ".env.demo"), "utf8")
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(/=(.*)/s).slice(0, 2)),
);
if (env.DEMO_NETWORK !== "testnet") throw new Error("testnet only");

const MUX_ID = process.env.MUX_ID ?? "1001";
const AMOUNT = process.env.AMOUNT_STROOPS ?? "250000000"; // 25 MUXUSD, 7 decimals
const server = new rpc.Server(env.DEMO_RPC_URL);
const asset = new Asset(env.DEMO_ASSET_CODE, env.DEMO_ASSET_ISSUER);
const payer = Keypair.fromSecret(
  execFileSync("stellar", ["keys", "secret", env.DEMO_PAYER_1_IDENTITY], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(),
);
if (payer.publicKey() !== env.DEMO_PAYER_1_ADDRESS) throw new Error("payer key does not match .env.demo");

const w = encodeMuxedContractAddress(env.DEMO_VAULT_ID, MUX_ID);
console.log("vault C address :", env.DEMO_VAULT_ID);
console.log("mux id          :", MUX_ID);
console.log("destination W...:", w);
console.log("strkey valid    :", StrKey.isValidMuxedContract(w));

const account = await server.getAccount(payer.publicKey());
let tx = new TransactionBuilder(account, { fee: "100", networkPassphrase: Networks.TESTNET }).addSacTransferOperation(w, asset, AMOUNT).setTimeout(120).build();
tx.sign(payer);

const sent = await server.sendTransaction(tx);
console.log("send status     :", sent.status, "hash", sent.hash);
if (sent.status === "ERROR") {
  console.log("errorResult:", sent.errorResult?.toXDR("base64"));
  process.exit(2);
}

let res;
for (let i = 0; i < 30; i++) {
  res = await server.getTransaction(sent.hash);
  if (res.status !== "NOT_FOUND") break;
  await new Promise((r) => setTimeout(r, 1000));
}
console.log("tx status       :", res.status, "ledger", res.ledger);
if (res.status !== "SUCCESS") {
  console.log("resultXdr:", res.resultXdr?.toXDR?.("base64"));
  process.exit(3);
}

// Events. Retry briefly: events may lag the transaction by a ledger.
const transferSym = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
let found;
for (let i = 0; i < 10 && !found; i++) {
  const ev = await server.getEvents({
    startLedger: res.ledger,
    filters: [{ type: "contract", contractIds: [env.DEMO_ASSET_SAC_ID], topics: [[transferSym, "**"]] }],
    limit: 100,
  });
  found = ev.events.find((e) => e.txHash === sent.hash);
  if (!found) await new Promise((r) => setTimeout(r, 1500));
}
if (!found) {
  console.log("NO EVENT FOUND for the transaction");
  process.exit(4);
}

const topics = found.topic.map((t) => scValToNative(t));
const value = scValToNative(found.value);
console.log("event id        :", found.id);
console.log(
  "topics          :",
  JSON.stringify(topics, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
);
console.log(
  "value           :",
  JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
);
const ok = typeof value === "object" && value !== null && String(value.to_muxed_id) === MUX_ID && String(value.amount) === AMOUNT;
console.log("RESULT          :", ok ? "to_muxed_id and amount match what was sent" : "MISMATCH");

const fixture = {
  note: "Testnet only. Raw RPC getEvents entry for a SAC transfer to a CAP-84 W address (spike R-01).",
  network: "testnet",
  txHash: sent.hash,
  ledger: res.ledger,
  sacContractId: env.DEMO_ASSET_SAC_ID,
  vaultContractId: env.DEMO_VAULT_ID,
  destinationW: w,
  muxId: MUX_ID,
  amountStroops: AMOUNT,
  event: {
    id: found.id,
    type: found.type,
    ledger: found.ledger,
    ledgerClosedAt: found.ledgerClosedAt,
    contractId: found.contractId?.toString?.() ?? String(found.contractId),
    txHash: found.txHash,
    inSuccessfulContractCall: found.inSuccessfulContractCall,
    topicXdr: found.topic.map((t) => t.toXDR("base64")),
    valueXdr: found.value.toXDR("base64"),
  },
};
const out = resolve(root, "packages/stellar/fixtures/cap84-sac-transfer-event.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(fixture, null, 2) + "\n");
console.log("fixture written :", out.replace(root + "/", ""));
process.exit(ok ? 0 : 5);
