import { describe, expect, it } from "vitest";
import { DemoError, loadDemoConfig } from "./config.ts";

const DEMO = {
  DEMO_NETWORK: "testnet",
  DEMO_RPC_URL: "https://rpc.invalid",
  DEMO_ASSET_CODE: "MUXUSD",
  DEMO_ASSET_ISSUER: "GISSUER",
  DEMO_ASSET_SAC_ID: "CSAC",
  DEMO_PAYER_1_ADDRESS: "GP1",
  DEMO_PAYER_1_IDENTITY: "muxpay-demo-payer-1",
  DEMO_PAYER_2_ADDRESS: "GP2",
  DEMO_PAYER_2_IDENTITY: "muxpay-demo-payer-2",
  DEMO_PAYER_3_ADDRESS: "GP3",
  DEMO_PAYER_3_IDENTITY: "muxpay-demo-payer-3",
  // The older vault that .env.demo may still carry: the demo must not use it.
  DEMO_VAULT_ID: "COLDVAULT",
};
const VAULT = { VAULT_NETWORK: "testnet", VAULT_CONTRACT_ID: "CVAULT" };

describe("loadDemoConfig", () => {
  it("reads the asset, the three payers and the vault that scripts/deploy-vault.mjs wrote", () => {
    expect(loadDemoConfig(DEMO, VAULT)).toEqual({
      rpcUrl: "https://rpc.invalid",
      assetCode: "MUXUSD",
      assetIssuer: "GISSUER",
      assetSacId: "CSAC",
      vaultContractId: "CVAULT",
      payers: [
        { address: "GP1", identity: "muxpay-demo-payer-1" },
        { address: "GP2", identity: "muxpay-demo-payer-2" },
        { address: "GP3", identity: "muxpay-demo-payer-3" },
      ],
    });
  });

  it("does not fall back to DEMO_VAULT_ID: a vault the deploy script did not just verify is not the demo's", () => {
    expect(() => loadDemoConfig(DEMO, {})).toThrow(/VAULT_NETWORK is missing from \.env\.vault\. Deploy the vault first: node scripts\/deploy-vault\.mjs/);
    expect(() => loadDemoConfig(DEMO, { VAULT_NETWORK: "testnet" })).toThrow(/VAULT_CONTRACT_ID is missing from \.env\.vault/);
  });

  it.each([
    "DEMO_RPC_URL",
    "DEMO_ASSET_CODE",
    "DEMO_ASSET_ISSUER",
    "DEMO_ASSET_SAC_ID",
    "DEMO_PAYER_1_ADDRESS",
    "DEMO_PAYER_2_IDENTITY",
    "DEMO_PAYER_3_ADDRESS",
  ])("names %s and the script that writes it when it is missing or empty", (key) => {
    expect(() => loadDemoConfig({ ...DEMO, [key]: undefined }, VAULT)).toThrow(
      new RegExp(`${key} is missing from \\.env\\.demo\\. Run scripts/testnet-setup\\.sh first\\.`),
    );
    expect(() => loadDemoConfig({ ...DEMO, [key]: "" }, VAULT)).toThrow(DemoError);
  });

  it("refuses any network but testnet, in either file", () => {
    expect(() => loadDemoConfig({ ...DEMO, DEMO_NETWORK: "mainnet" }, VAULT)).toThrow("The demo runs on testnet only.");
    expect(() => loadDemoConfig(DEMO, { ...VAULT, VAULT_NETWORK: "public" })).toThrow("The demo runs on testnet only.");
  });
});
