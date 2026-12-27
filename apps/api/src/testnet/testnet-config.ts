import { parseEnv } from "node:util";

/** What the CAP-84 flow test needs. Everything but `payerSecret` is public. */
export interface TestnetConfig {
  readonly rpcUrl: string;
  readonly assetCode: string;
  readonly assetIssuer: string;
  /** The SAC of the asset, as a `C...` strkey. */
  readonly assetSacId: string;
  readonly vaultContractId: string;
  /** The vault's Wasm hash: the allow-list the API verifies registered vaults against. */
  readonly vaultWasmHash: string;
  /** The secret key of a funded account that holds the asset. Never printed, never written. */
  readonly payerSecret: string;
}

export class TestnetConfigError extends Error {
  override readonly name = "TestnetConfigError";
}

export interface ConfigSources {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The text of a file at the repository root, or `undefined` when it does not exist. */
  readonly readFile: (name: string) => string | undefined;
  /** The secret of a Stellar CLI identity, or `undefined` when there is none. */
  readonly keystoreSecret: (identity: string) => string | undefined;
}

const PUBLIC_TESTNET_RPC = "https://soroban-testnet.stellar.org";

function fileValues(sources: ConfigSources, name: string): Record<string, string | undefined> {
  const text = sources.readFile(name);
  return text === undefined ? {} : { ...parseEnv(text) };
}

function first(...values: (string | undefined)[]): string | undefined {
  return values.find((value) => value !== undefined && value !== "");
}

/**
 * Reads the configuration of the testnet test. Each value comes from its `TESTNET_*` variable (the manual workflow sets
 * them from the `testnet` environment), and failing that from the files the demo setup writes at the repository root
 * (`.env.demo`, `.env.vault`); the payer's secret failing that from the Stellar CLI keystore (the identity `.env.demo`
 * names for payer 1). Every missing value is named in one error, and the secret is never part of a message.
 */
export function loadTestnetConfig(sources: ConfigSources): TestnetConfig {
  const { env } = sources;
  const demo = fileValues(sources, ".env.demo");
  const vault = fileValues(sources, ".env.vault");
  const payerIdentity = first(env.MUXPAY_TESTNET_PAYER_IDENTITY, demo.DEMO_PAYER_1_IDENTITY);

  const found = {
    assetCode: first(env.MUXPAY_TESTNET_ASSET_CODE, demo.DEMO_ASSET_CODE),
    assetIssuer: first(env.MUXPAY_TESTNET_ASSET_ISSUER, demo.DEMO_ASSET_ISSUER),
    assetSacId: first(env.MUXPAY_TESTNET_ASSET_SAC_ID, demo.DEMO_ASSET_SAC_ID),
    vaultContractId: first(env.MUXPAY_TESTNET_VAULT_ID, vault.VAULT_CONTRACT_ID),
    vaultWasmHash: first(env.MUXPAY_TESTNET_VAULT_WASM_HASH, vault.VAULT_WASM_SHA256),
    payerSecret: first(env.MUXPAY_TESTNET_PAYER_SECRET, payerIdentity === undefined ? undefined : sources.keystoreSecret(payerIdentity)),
  };
  const wanted: Record<keyof typeof found, string> = {
    assetCode: "MUXPAY_TESTNET_ASSET_CODE (or DEMO_ASSET_CODE in .env.demo)",
    assetIssuer: "MUXPAY_TESTNET_ASSET_ISSUER (or DEMO_ASSET_ISSUER in .env.demo)",
    assetSacId: "MUXPAY_TESTNET_ASSET_SAC_ID (or DEMO_ASSET_SAC_ID in .env.demo)",
    vaultContractId: "MUXPAY_TESTNET_VAULT_ID (or VAULT_CONTRACT_ID in .env.vault)",
    vaultWasmHash: "MUXPAY_TESTNET_VAULT_WASM_HASH (or VAULT_WASM_SHA256 in .env.vault)",
    payerSecret: "MUXPAY_TESTNET_PAYER_SECRET (or a Stellar CLI identity named by MUXPAY_TESTNET_PAYER_IDENTITY or DEMO_PAYER_1_IDENTITY)",
  };
  const missing = (Object.keys(wanted) as (keyof typeof found)[]).filter((key) => found[key] === undefined).map((key) => wanted[key]);
  if (missing.length > 0) {
    throw new TestnetConfigError(
      `The testnet test is missing: ${missing.join("; ")}. Run scripts/testnet-setup.sh and scripts/deploy-vault.mjs, or set the variables (docs/development/conventions.md#testnet-tests).`,
    );
  }
  const network = first(env.MUXPAY_TESTNET_NETWORK, demo.DEMO_NETWORK) ?? "testnet";
  if (network !== "testnet") throw new TestnetConfigError("The testnet test sends real transactions and runs on testnet only.");
  return {
    rpcUrl: first(env.MUXPAY_TESTNET_RPC_URL, demo.DEMO_RPC_URL) ?? PUBLIC_TESTNET_RPC,
    assetCode: found.assetCode ?? "",
    assetIssuer: found.assetIssuer ?? "",
    assetSacId: found.assetSacId ?? "",
    vaultContractId: found.vaultContractId ?? "",
    vaultWasmHash: found.vaultWasmHash ?? "",
    payerSecret: found.payerSecret ?? "",
  };
}
