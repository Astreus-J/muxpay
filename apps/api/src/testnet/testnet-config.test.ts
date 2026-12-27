import { describe, expect, it } from "vitest";
import { loadTestnetConfig, TestnetConfigError, type ConfigSources } from "./testnet-config.js";

const SECRET = "fake-secret-for-tests";
const DEMO = [
  "DEMO_NETWORK=testnet",
  "DEMO_RPC_URL=https://rpc.demo.invalid",
  "DEMO_ASSET_CODE=MUXUSD",
  "DEMO_ASSET_ISSUER=GISSUER",
  "DEMO_ASSET_SAC_ID=CSAC",
  "DEMO_PAYER_1_IDENTITY=payer-one",
].join("\n");
const VAULT = ["VAULT_NETWORK=testnet", "VAULT_CONTRACT_ID=CVAULT", `VAULT_WASM_SHA256=${"ab".repeat(32)}`].join("\n");

function sources(overrides: Partial<ConfigSources> & { files?: Record<string, string>; keys?: Record<string, string> } = {}): ConfigSources {
  const { files = {}, keys = {}, ...rest } = overrides;
  return { env: {}, readFile: (name) => files[name], keystoreSecret: (identity) => keys[identity], ...rest };
}

describe("loadTestnetConfig", () => {
  it("reads the public values from the demo files and the secret from the Stellar CLI keystore", () => {
    const config = loadTestnetConfig(sources({ files: { ".env.demo": DEMO, ".env.vault": VAULT }, keys: { "payer-one": SECRET } }));
    expect(config).toEqual({
      rpcUrl: "https://rpc.demo.invalid",
      assetCode: "MUXUSD",
      assetIssuer: "GISSUER",
      assetSacId: "CSAC",
      vaultContractId: "CVAULT",
      vaultWasmHash: "ab".repeat(32),
      payerSecret: SECRET,
    });
  });

  it("takes every value from the TESTNET_ variables when they are set, before the files", () => {
    const env = {
      MUXPAY_TESTNET_RPC_URL: "https://rpc.env.invalid",
      MUXPAY_TESTNET_ASSET_CODE: "ENVUSD",
      MUXPAY_TESTNET_ASSET_ISSUER: "GENV",
      MUXPAY_TESTNET_ASSET_SAC_ID: "CENVSAC",
      MUXPAY_TESTNET_VAULT_ID: "CENVVAULT",
      MUXPAY_TESTNET_VAULT_WASM_HASH: "cd".repeat(32),
      MUXPAY_TESTNET_PAYER_SECRET: "SENV",
    };
    const config = loadTestnetConfig(sources({ env, files: { ".env.demo": DEMO, ".env.vault": VAULT }, keys: { "payer-one": SECRET } }));
    expect(config).toEqual({
      rpcUrl: "https://rpc.env.invalid",
      assetCode: "ENVUSD",
      assetIssuer: "GENV",
      assetSacId: "CENVSAC",
      vaultContractId: "CENVVAULT",
      vaultWasmHash: "cd".repeat(32),
      payerSecret: "SENV",
    });
  });

  it("uses the public testnet RPC when nothing names one, and an identity named by MUXPAY_TESTNET_PAYER_IDENTITY", () => {
    const env = {
      MUXPAY_TESTNET_ASSET_CODE: "A",
      MUXPAY_TESTNET_ASSET_ISSUER: "G",
      MUXPAY_TESTNET_ASSET_SAC_ID: "C",
      MUXPAY_TESTNET_VAULT_ID: "CV",
      MUXPAY_TESTNET_VAULT_WASM_HASH: "ab".repeat(32),
      MUXPAY_TESTNET_PAYER_IDENTITY: "other",
    };
    const config = loadTestnetConfig(sources({ env, keys: { other: "SOTHER", "payer-one": SECRET } }));
    expect(config.rpcUrl).toBe("https://soroban-testnet.stellar.org");
    expect(config.payerSecret).toBe("SOTHER");
  });

  it("treats an empty variable as unset", () => {
    const config = loadTestnetConfig(
      sources({ env: { MUXPAY_TESTNET_ASSET_CODE: "" }, files: { ".env.demo": DEMO, ".env.vault": VAULT }, keys: { "payer-one": SECRET } }),
    );
    expect(config.assetCode).toBe("MUXUSD");
  });

  it("names every missing value in one error, and never the secret", () => {
    const failure = (() => {
      try {
        loadTestnetConfig(sources({ env: { MUXPAY_TESTNET_PAYER_SECRET: "" } }));
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(failure).toBeInstanceOf(TestnetConfigError);
    const message = (failure as Error).message;
    for (const name of [
      "MUXPAY_TESTNET_ASSET_CODE",
      "MUXPAY_TESTNET_ASSET_ISSUER",
      "MUXPAY_TESTNET_ASSET_SAC_ID",
      "MUXPAY_TESTNET_VAULT_ID",
      "MUXPAY_TESTNET_VAULT_WASM_HASH",
      "MUXPAY_TESTNET_PAYER_SECRET",
    ]) {
      expect(message).toContain(name);
    }
  });

  it("does not name the values that are there", () => {
    expect(() => loadTestnetConfig(sources({ files: { ".env.demo": DEMO, ".env.vault": VAULT } }))).toThrow(/missing: MUXPAY_TESTNET_PAYER_SECRET/);
    try {
      loadTestnetConfig(sources({ files: { ".env.demo": DEMO, ".env.vault": VAULT } }));
    } catch (error) {
      expect((error as Error).message).not.toContain("MUXPAY_TESTNET_ASSET_CODE");
    }
  });

  it("refuses any network but testnet", () => {
    const files = { ".env.demo": DEMO.replace("DEMO_NETWORK=testnet", "DEMO_NETWORK=mainnet"), ".env.vault": VAULT };
    expect(() => loadTestnetConfig(sources({ files, keys: { "payer-one": SECRET } }))).toThrow(/testnet only/);
    expect(() =>
      loadTestnetConfig(
        sources({ env: { MUXPAY_TESTNET_NETWORK: "mainnet" }, files: { ".env.demo": DEMO, ".env.vault": VAULT }, keys: { "payer-one": SECRET } }),
      ),
    ).toThrow(/testnet only/);
  });
});
