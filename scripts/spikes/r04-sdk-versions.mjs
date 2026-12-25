#!/usr/bin/env node
/**
 * R-04 (experiment E-04): can a given version of @stellar/stellar-sdk handle a `W...` destination?
 *
 * Read-only: it builds and simulates a transfer on testnet and never sends or signs anything. The payer is a PUBLIC
 * address that only has to exist on testnet (it is the source of the simulation).
 *
 *   mkdir v17.3.0 && cd v17.3.0 && echo '{"type":"module"}' > package.json
 *   npm install @stellar/stellar-sdk@17.3.0 --ignore-scripts --no-audit --no-fund
 *   cp <repo>/scripts/spikes/r04-sdk-versions.mjs .
 *   node r04-sdk-versions.mjs G...PAYER --make-ref   # only with a version that can encode a W (17.3.0 or later): writes ref.json
 *   node r04-sdk-versions.mjs G...PAYER              # prints one JSON object with what that version could do
 *
 * `ref.json` holds a `W...` and an unsigned transaction that pays it, built by a version that can; the older versions
 * are asked to parse it, because a wallet decodes the transaction it is asked to sign.
 * The results of 2026-12-25 are in docs/research/technical-validation.md, section 12.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as sdk from "@stellar/stellar-sdk";

const payer = process.argv[2];
if (!payer || !sdk.StrKey.isValidEd25519PublicKey(payer)) {
  console.error("usage: node r04-sdk-versions.mjs <public G... address that exists on testnet> [--make-ref]");
  process.exit(2);
}
const VAULT = "CD2ZKRSCM3KRVVDG4WRBTGESO4WJAUGP4JYCHD6MSMYU6XPH4SDNL7DG"; // the demo vault, testnet
const SAC = "CBOA6VGDWRBWS5SCI74HEJKQKTMRFY6EWO4KGPUIHAMR2VRPJCEIPTPZ"; // the demo MUXUSD asset, testnet
const server = new sdk.rpc.Server("https://soroban-testnet.stellar.org");

function transferTx(account, w) {
  return new sdk.TransactionBuilder(account, { fee: "1000000", networkPassphrase: sdk.Networks.TESTNET })
    .addOperation(
      sdk.Operation.invokeContractFunction({
        contract: SAC,
        function: "transfer",
        args: [sdk.nativeToScVal(payer, { type: "address" }), sdk.nativeToScVal(w, { type: "address" }), sdk.nativeToScVal(1_000_000n, { type: "i128" })],
      }),
    )
    .setTimeout(300)
    .build();
}

if (process.argv.includes("--make-ref")) {
  const w = sdk.encodeMuxedContractAddress(VAULT, "5");
  const tx = transferTx(await server.getAccount(payer), w);
  writeFileSync("ref.json", JSON.stringify({ W: w, xdr: tx.toXDR() }));
  console.log(`wrote ref.json for ${w}`);
  process.exit(0);
}
if (!existsSync("ref.json")) {
  console.error("ref.json is missing: run it with --make-ref under a version that can encode a W address");
  process.exit(2);
}
const ref = JSON.parse(readFileSync("ref.json", "utf8"));
const version = JSON.parse(readFileSync("node_modules/@stellar/stellar-sdk/package.json", "utf8")).version;
const out = { version };
const attempt = async (name, run) => {
  try {
    out[name] = await run();
  } catch (error) {
    out[name] = `ERROR: ${String(error instanceof Error ? error.message : error).slice(0, 90)}`;
  }
};
await attempt("has encodeMuxedContractAddress", () => typeof sdk.encodeMuxedContractAddress === "function");
await attempt("Address.fromString(W)", () => `ok ${sdk.Address.fromString(ref.W).toString().slice(0, 4)}`);
await attempt("nativeToScVal(W)", () => (sdk.nativeToScVal(ref.W, { type: "address" }), "ok"));
await attempt("TransactionBuilder.fromXDR(a transaction that pays a W)", () => {
  const tx = sdk.TransactionBuilder.fromXDR(ref.xdr, sdk.Networks.TESTNET);
  return tx.toXDR() === ref.xdr ? "ok, round trip identical" : "parsed, round trip differs";
});
await attempt("build and simulate on testnet", async () => {
  const sim = await server.simulateTransaction(transferTx(await server.getAccount(payer), ref.W));
  return sdk.rpc.Api.isSimulationSuccess(sim) ? "simulation success" : `simulation failed: ${String(sim.error).slice(0, 80)}`;
});
console.log(JSON.stringify(out, null, 1));
