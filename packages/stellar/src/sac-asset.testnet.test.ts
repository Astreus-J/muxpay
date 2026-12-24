import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NETWORKS } from "./network.js";
import { RpcClient } from "./rpc-client.js";
import { checkSacContract, deriveSacContractId } from "./sac-asset.js";

// Read-only: asks the public testnet RPC for the instance entries of contracts that are already deployed. It sends no transaction.
const capture = (name: string): { contractId: string; asset: { code: string; issuer: string } } =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8")) as {
    contractId: string;
    asset: { code: string; issuer: string };
  };
const muxusd = capture("sac-instance-muxusd-testnet.json");
const vault = capture("vault-instance-testnet.json");

describe("SAC asset helpers against the public testnet", { tags: ["testnet"] }, () => {
  const rpc = new RpcClient({ endpoints: [NETWORKS.testnet.defaultRpcUrl ?? ""] });

  it("derives the id of a deployed SAC and the node confirms it wraps that asset", { timeout: 60_000 }, async () => {
    const asset = { type: "credit", ...muxusd.asset } as const;
    const id = deriveSacContractId(asset, "testnet");
    expect(id).toBe(muxusd.contractId);
    expect(await checkSacContract(rpc, id, "testnet", asset)).toMatchObject({ ok: true, asset, decimals: 7 });
  });

  it("derives the native asset's id and the node confirms it", { timeout: 60_000 }, async () => {
    const id = deriveSacContractId({ type: "native" }, "testnet");
    expect(await checkSacContract(rpc, id, "testnet", { type: "native" })).toMatchObject({ ok: true, asset: { type: "native" } });
  });

  it("refuses the deployed vault: a contract that is not a SAC", { timeout: 60_000 }, async () => {
    expect(await checkSacContract(rpc, vault.contractId, "testnet")).toMatchObject({ ok: false, reason: "not_sac" });
  });

  it("refuses the derived id of an asset nobody issued, as not found", { timeout: 60_000 }, async () => {
    const unissued = deriveSacContractId({ type: "credit", code: "QA04", issuer: muxusd.asset.issuer }, "testnet");
    expect(await checkSacContract(rpc, unissued, "testnet")).toMatchObject({ ok: false, reason: "not_found" });
  });
});
