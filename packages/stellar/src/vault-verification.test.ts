import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { contractInstanceKey, parseContractInstance, readContractInstance, type ContractInstance, type LedgerEntryReader } from "./contract-instance.js";
import type { GetLedgerEntriesResponse } from "./rpc-client.js";
import { verifyVaultCode } from "./vault-verification.js";

// Real: the instance entry of the vault that scripts/deploy-vault.mjs deployed on the testnet (vault-instance-testnet.json) and
// of the USDC Stellar Asset Contract (sac-instance-usdc-testnet.json), both as getLedgerEntries answered them.
const readJson = <T>(name: string): T => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8")) as T;

const vault = readJson<{
  contractId: string;
  wasmHash: string;
  roles: { owner: string; operator: string; treasury: string };
  response: GetLedgerEntriesResponse;
}>("vault-instance-testnet.json");
const usdc = readJson<{ contractId: string; response: GetLedgerEntriesResponse }>("sac-instance-usdc-testnet.json");

const nodeAnswering = (response: GetLedgerEntriesResponse): LedgerEntryReader & { asked: string[][] } => {
  const asked: string[][] = [];
  return {
    asked,
    getLedgerEntries: (keys) => {
      asked.push([...keys]);
      return Promise.resolve(response);
    },
  };
};

const BUILD_HASH = "3d10b58a7fece8c7ae4c5c3592cb8a662b6ee3e4b14614a8571ccea02472a1eb";
const OTHER_HASH = "cd".repeat(32);
const strict = { allowList: [BUILD_HASH], allowUnverified: false } as const;

describe("the vault deployed on the testnet (real entry)", () => {
  it("is what the fixture says: a Wasm contract running the hash of the C-03 build", async () => {
    expect(vault.wasmHash).toBe(BUILD_HASH);
    const node = nodeAnswering(vault.response);
    const lookup = await readContractInstance(node, vault.contractId);
    expect(lookup.instance).toEqual({ kind: "wasm", wasmHash: BUILD_HASH });
    expect(lookup.latestLedger).toBe(vault.response.latestLedger);
    // The key this code asks for is the key the node answered under, so the derivation is right for a real entry.
    expect(node.asked).toEqual([[contractInstanceKey(vault.contractId)]]);
    expect(vault.response.entries[0]?.key).toBe(contractInstanceKey(vault.contractId));
  });

  it("holds the three roles as values in its instance storage, under the keys the contract declares", () => {
    const entry = xdr.LedgerEntryData.fromXDR(vault.response.entries[0]!.xdr, "base64");
    if (entry.type !== "contractData" || entry.contractData.val.type !== "scvContractInstance") throw new Error("not an instance entry");
    const stored: Record<string, string> = Object.fromEntries(
      (entry.contractData.val.instance.storage ?? []).map((item) => [
        (scValToNative(item.key) as string[])[0] as string,
        Address.fromScVal(item.val).toString(),
      ]),
    );
    expect(stored).toEqual({ Owner: vault.roles.owner, Operator: vault.roles.operator, Treasury: vault.roles.treasury });
  });

  it("was kept alive for 90 days by init, which is the rent policy of C-03", () => {
    const entry = vault.response.entries[0]!;
    expect(entry.liveUntilLedgerSeq! - entry.lastModifiedLedgerSeq).toBe(90 * 17_280);
  });
});

describe("verifyVaultCode", () => {
  const instance = (hash: string): ContractInstance => ({ kind: "wasm", wasmHash: hash });
  const real = (): ContractInstance => parseContractInstance(vault.response.entries[0]!.xdr, vault.contractId);

  it("trusts the vault whose code hash is on the allow-list", () => {
    expect(verifyVaultCode(real(), strict)).toEqual({ status: "trusted", wasmHash: BUILD_HASH });
  });

  it("trusts it among other hashes, and refuses it when only others are listed", () => {
    expect(verifyVaultCode(real(), { allowList: [OTHER_HASH, BUILD_HASH, "ef".repeat(32)], allowUnverified: false })).toMatchObject({ status: "trusted" });
    expect(verifyVaultCode(real(), { allowList: [OTHER_HASH], allowUnverified: false })).toEqual({
      status: "refused",
      reason: "unknown_code",
      wasmHash: BUILD_HASH,
    });
  });

  it("refuses everything when the allow-list is empty", () => {
    expect(verifyVaultCode(real(), { allowList: [], allowUnverified: false })).toEqual({ status: "refused", reason: "unknown_code", wasmHash: BUILD_HASH });
  });

  it("refuses code that is not listed, and says which hash it saw", () => {
    expect(verifyVaultCode(instance(OTHER_HASH), strict)).toEqual({ status: "refused", reason: "unknown_code", wasmHash: OTHER_HASH });
  });

  it("matches the whole hash, and exactly: one character off, a prefix, or another case is another code", () => {
    const flipped = `${BUILD_HASH.slice(0, 63)}${BUILD_HASH.endsWith("b") ? "c" : "b"}`;
    for (const hash of [flipped, BUILD_HASH.slice(0, 62), `${BUILD_HASH}00`, BUILD_HASH.toUpperCase()]) {
      expect(verifyVaultCode(instance(hash), strict)).toMatchObject({ status: "refused", reason: "unknown_code" });
    }
    expect(verifyVaultCode(instance(BUILD_HASH), { allowList: [BUILD_HASH.toUpperCase()], allowUnverified: false })).toMatchObject({ status: "refused" });
  });

  it("lets unknown code through as unverified only when the development override is on", () => {
    expect(verifyVaultCode(instance(OTHER_HASH), { ...strict, allowUnverified: true })).toEqual({ status: "unverified", wasmHash: OTHER_HASH });
    expect(verifyVaultCode(instance(OTHER_HASH), strict)).toMatchObject({ status: "refused" });
  });

  it("does not call a listed vault unverified just because the override is on", () => {
    expect(verifyVaultCode(real(), { ...strict, allowUnverified: true })).toEqual({ status: "trusted", wasmHash: BUILD_HASH });
  });

  it("never lets the override make a missing contract or a non-Wasm contract a vault", () => {
    const lenient = { allowList: [BUILD_HASH], allowUnverified: true };
    expect(verifyVaultCode(null, lenient)).toEqual({ status: "refused", reason: "not_found" });
    expect(verifyVaultCode(null, strict)).toEqual({ status: "refused", reason: "not_found" });
    const sac = parseContractInstance(usdc.response.entries[0]!.xdr, usdc.contractId);
    expect(sac.kind).toBe("stellar_asset");
    expect(verifyVaultCode(sac, lenient)).toEqual({ status: "refused", reason: "not_wasm" });
    expect(verifyVaultCode(sac, strict)).toEqual({ status: "refused", reason: "not_wasm" });
    expect(verifyVaultCode({ kind: "other" }, lenient)).toEqual({ status: "refused", reason: "not_wasm" });
  });
});
