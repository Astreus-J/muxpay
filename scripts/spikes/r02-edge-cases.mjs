#!/usr/bin/env node
// Spike R-02 / experiment E-02: edge cases of a SAC transfer to a CAP-84 muxed contract address (W...) on testnet.
// Default: SIMULATE every case (read-only, nothing is sent) and print what the network says.
// SEND=1: submit the cases named in CASES (comma separated ids, default all that simulate cleanly), read each
// transaction back and the event it produced, and write a fixture per case to packages/stellar/fixtures/r02/.
// Testnet only. Secrets come from the Stellar CLI keystore, stay in memory and are never printed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  encodeMuxedContractAddress,
  nativeToScVal,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const env = Object.fromEntries(
  readFileSync(resolve(root, ".env.demo"), "utf8")
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(/=(.*)/s).slice(0, 2)),
);
if (env.DEMO_NETWORK !== "testnet") throw new Error("testnet only");

const SEND = process.env.SEND === "1";
const only = process.env.CASES ? new Set(process.env.CASES.split(",")) : null;
const server = new rpc.Server(env.DEMO_RPC_URL);
// AUTH=1 runs the AUTH_REQUIRED cases instead, with a second asset whose issuer has that flag (see the header).
const AUTH = process.env.AUTH === "1";
const authIssuerAddress = AUTH ? process.env.AUTH_ISSUER_ADDRESS : undefined;
const sacId = AUTH ? process.env.AUTH_SAC_ID : env.DEMO_ASSET_SAC_ID;
const asset = AUTH ? new Asset(process.env.AUTH_ASSET_CODE, authIssuerAddress) : new Asset(env.DEMO_ASSET_CODE, env.DEMO_ASSET_ISSUER);
if (AUTH && !(authIssuerAddress && sacId && process.env.AUTH_ASSET_CODE)) throw new Error("AUTH=1 needs AUTH_ASSET_CODE, AUTH_ISSUER_ADDRESS and AUTH_SAC_ID");
const U64_MAX = (1n << 64n) - 1n;
const I64_MAX = (1n << 63n) - 1n;

const keypair = (identity, expected) => {
  const kp = Keypair.fromSecret(execFileSync("stellar", ["keys", "secret", identity], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  if (kp.publicKey() !== expected) throw new Error(`${identity} does not match .env.demo`);
  return kp;
};
const payer = keypair(env.DEMO_PAYER_1_IDENTITY, env.DEMO_PAYER_1_ADDRESS);
const issuer = AUTH ? keypair("muxpay-demo-issuer-authreq", authIssuerAddress) : keypair("muxpay-demo-issuer", env.DEMO_ASSET_ISSUER);

// A contract id that no instance was ever created for: a hash of a fixed phrase, so the case is repeatable.
const undeployed = StrKey.encodeContract(createHash("sha256").update("muxpay-r02-undeployed-contract").digest());

const AUTH_CASES = [
  // Run once before the issuer authorizes the vault (expected to be refused) and once after (set LABEL to tell them apart).
  {
    id: `authreq-mint-${process.env.LABEL ?? "run"}`,
    what: "the issuer mints an AUTH_REQUIRED asset to a W address",
    from: issuer,
    to: encodeMuxedContractAddress(env.DEMO_VAULT_ID, "1010"),
    amount: "1000000",
  },
];
const CASES = (
  AUTH
    ? AUTH_CASES
    : [
        { id: "id-zero", what: "mux id 0 to the demo vault", from: payer, to: encodeMuxedContractAddress(env.DEMO_VAULT_ID, "0"), amount: "1000000" },
        {
          id: "id-u64-max",
          what: "mux id 2^64-1 to the demo vault",
          from: payer,
          to: encodeMuxedContractAddress(env.DEMO_VAULT_ID, U64_MAX.toString()),
          amount: "1000000",
        },
        {
          id: "undeployed",
          what: "a W address over a contract id with no instance",
          from: payer,
          to: encodeMuxedContractAddress(undeployed, "7"),
          amount: "1000000",
        },
        {
          id: "mint",
          what: "the issuer as sender (mint) to a W address",
          from: issuer,
          to: encodeMuxedContractAddress(env.DEMO_VAULT_ID, "1002"),
          amount: "1000000",
        },
        {
          id: "mint-above-i64",
          what: "the issuer mints 2^63 (above i64::MAX) to a W address",
          from: issuer,
          to: encodeMuxedContractAddress(env.DEMO_VAULT_ID, "1003"),
          amount: (I64_MAX + 1n).toString(),
        },
        {
          id: "payer-above-i64",
          what: "a payer without that balance sends 2^63 to a W address",
          from: payer,
          to: encodeMuxedContractAddress(env.DEMO_VAULT_ID, "1004"),
          amount: (I64_MAX + 1n).toString(),
        },
      ]
).filter((c) => only === null || only.has(c.id));

const show = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

for (const c of CASES) {
  console.log(`\n== ${c.id}: ${c.what}`);
  console.log("   to      :", c.to, "valid strkey:", StrKey.isValidMuxedContract(c.to));
  console.log("   amount  :", c.amount, "from:", c.from.publicKey().slice(0, 6) + "…");
  let tx;
  try {
    const account = await server.getAccount(c.from.publicKey());
    // The SDK's helper caps the amount at i64::MAX; a SAC amount is an i128, so a call is built by hand.
    const builder = new TransactionBuilder(account, { fee: "100", networkPassphrase: Networks.TESTNET });
    tx = (
      BigInt(c.amount) > I64_MAX
        ? builder.addOperation(
            Operation.invokeContractFunction({
              contract: sacId,
              function: "transfer",
              args: [Address.fromString(c.from.publicKey()).toScVal(), Address.fromString(c.to).toScVal(), nativeToScVal(BigInt(c.amount), { type: "i128" })],
            }),
          )
        : builder.addSacTransferOperation(c.to, asset, c.amount)
    )
      .setTimeout(120)
      .build();
  } catch (e) {
    console.log("   BUILD FAILED  :", e.message);
    results.push({ id: c.id, stage: "build", outcome: "error", detail: e.message });
    continue;
  }
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    console.log("   SIMULATION    : error");
    console.log("   message       :", String(sim.error).slice(0, 400));
    results.push({ id: c.id, stage: "simulate", outcome: "error", detail: String(sim.error).slice(0, 400) });
    continue;
  }
  console.log("   SIMULATION    : ok, minResourceFee", sim.minResourceFee);
  results.push({ id: c.id, stage: "simulate", outcome: "ok", detail: `minResourceFee ${sim.minResourceFee}` });
  if (!SEND) continue;

  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(c.from);
  const sent = await server.sendTransaction(prepared);
  console.log("   send status   :", sent.status, "hash", sent.hash);
  if (sent.status === "ERROR") {
    results.push({ id: c.id, stage: "send", outcome: "error", detail: sent.errorResult?.toXDR("base64") });
    continue;
  }
  let res;
  for (let i = 0; i < 30; i++) {
    res = await server.getTransaction(sent.hash);
    if (res.status !== "NOT_FOUND") break;
    await sleep(1000);
  }
  console.log("   tx status     :", res.status, "ledger", res.ledger);
  if (res.status !== "SUCCESS") {
    results.push({ id: c.id, stage: "tx", outcome: res.status, hash: sent.hash, ledger: res.ledger, detail: res.resultXdr?.toXDR?.("base64") });
    continue;
  }
  let found;
  for (let i = 0; i < 10 && !found; i++) {
    const ev = await server.getEvents({
      startLedger: res.ledger,
      filters: [{ type: "contract", contractIds: [sacId] }],
      limit: 200,
    });
    found = ev.events.find((e) => e.txHash === sent.hash);
    if (!found) await sleep(1500);
  }
  if (!found) {
    console.log("   NO EVENT FOUND");
    results.push({ id: c.id, stage: "event", outcome: "no-event", hash: sent.hash, ledger: res.ledger });
    continue;
  }
  const topics = found.topic.map((t) => scValToNative(t));
  const value = scValToNative(found.value);
  console.log("   topics        :", show(topics));
  console.log("   value         :", show(value));
  results.push({ id: c.id, stage: "event", outcome: "success", hash: sent.hash, ledger: res.ledger, topics: show(topics), value: show(value) });
  const out = resolve(root, `packages/stellar/fixtures/r02/${c.id}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    JSON.stringify(
      {
        note: `Testnet only. Raw RPC getEvents entry for experiment E-02, case ${c.id}: ${c.what}.`,
        network: "testnet",
        txHash: sent.hash,
        ledger: res.ledger,
        sacContractId: sacId,
        destinationW: c.to,
        amountStroops: c.amount,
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
      },
      null,
      2,
    ) + "\n",
  );
}

console.log("\n== summary");
for (const r of results) console.log(show(r));
