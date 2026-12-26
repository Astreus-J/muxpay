import { Networks } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { isStellarNetwork, NETWORKS, networkOfPassphrase } from "./network.js";

describe("NETWORKS", () => {
  it("has the passphrases the SDK signs with", () => {
    expect(NETWORKS.testnet.passphrase).toBe(Networks.TESTNET);
    expect(NETWORKS.mainnet.passphrase).toBe(Networks.PUBLIC);
  });

  it("gives testnet the public RPC and mainnet none: a deployment chooses its provider", () => {
    expect(NETWORKS.testnet.defaultRpcUrl).toBe("https://soroban-testnet.stellar.org");
    expect(NETWORKS.mainnet.defaultRpcUrl).toBeUndefined();
  });
});

describe("networkOfPassphrase", () => {
  it("names the two networks and nothing else", () => {
    expect(networkOfPassphrase(Networks.TESTNET)).toBe("testnet");
    expect(networkOfPassphrase(Networks.PUBLIC)).toBe("mainnet");
    expect(networkOfPassphrase(Networks.FUTURENET)).toBeUndefined();
    expect(networkOfPassphrase("")).toBeUndefined();
    expect(networkOfPassphrase(Networks.TESTNET.toLowerCase())).toBeUndefined();
  });
});

describe("isStellarNetwork", () => {
  it("accepts the two names only", () => {
    expect(isStellarNetwork("testnet")).toBe(true);
    expect(isStellarNetwork("mainnet")).toBe(true);
    for (const other of ["Testnet", "public", "", undefined, null, 1]) expect(isStellarNetwork(other)).toBe(false);
  });
});
