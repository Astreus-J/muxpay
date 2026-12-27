import { parseEnv } from "node:util";
import { readFileSync } from "node:fs";

/** A problem the person running the demo can fix: the message says what to do. */
export class DemoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DemoError";
  }
}

export interface PayerRef {
  /** Where the payer's public address comes from, for the printout. */
  readonly address: string;
  /** Name of the Stellar CLI identity that holds the payer's secret key. The secret never touches this repository. */
  readonly identity: string;
}

export interface DemoConfig {
  readonly rpcUrl: string;
  readonly assetCode: string;
  readonly assetIssuer: string;
  readonly assetSacId: string;
  readonly vaultContractId: string;
  readonly payers: readonly [PayerRef, PayerRef, PayerRef];
}

export type EnvFile = Readonly<Record<string, string | undefined>>;

export function readEnvFile(path: string, hint: string): EnvFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new DemoError(`${path} not found. ${hint}`);
  }
  return parseEnv(text);
}

function need(file: EnvFile, key: string, where: string, hint: string): string {
  const value = file[key];
  if (value === undefined || value === "") throw new DemoError(`${key} is missing from ${where}. ${hint}`);
  return value;
}

const SETUP_HINT = "Run scripts/testnet-setup.sh first.";
const VAULT_HINT = "Deploy the vault first: node scripts/deploy-vault.mjs (see docs/operations/deployment.md).";

/**
 * Reads the public values of the demo: `.env.demo` (written by scripts/testnet-setup.sh) and `.env.vault` (written by
 * scripts/deploy-vault.mjs). Neither holds a secret key.
 */
export function loadDemoConfig(demo: EnvFile, vault: EnvFile): DemoConfig {
  if (need(demo, "DEMO_NETWORK", ".env.demo", SETUP_HINT) !== "testnet") throw new DemoError("The demo runs on testnet only.");
  if (need(vault, "VAULT_NETWORK", ".env.vault", VAULT_HINT) !== "testnet") throw new DemoError("The demo runs on testnet only.");
  const payer = (n: 1 | 2 | 3): PayerRef => ({
    address: need(demo, `DEMO_PAYER_${n}_ADDRESS`, ".env.demo", SETUP_HINT),
    identity: need(demo, `DEMO_PAYER_${n}_IDENTITY`, ".env.demo", SETUP_HINT),
  });
  return {
    rpcUrl: need(demo, "DEMO_RPC_URL", ".env.demo", SETUP_HINT),
    assetCode: need(demo, "DEMO_ASSET_CODE", ".env.demo", SETUP_HINT),
    assetIssuer: need(demo, "DEMO_ASSET_ISSUER", ".env.demo", SETUP_HINT),
    assetSacId: need(demo, "DEMO_ASSET_SAC_ID", ".env.demo", SETUP_HINT),
    vaultContractId: need(vault, "VAULT_CONTRACT_ID", ".env.vault", VAULT_HINT),
    payers: [payer(1), payer(2), payer(3)],
  };
}
