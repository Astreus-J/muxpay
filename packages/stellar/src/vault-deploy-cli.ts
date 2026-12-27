import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { Keypair, rpc, StrKey } from "@stellar/stellar-sdk";
import type { LedgerEntryReader } from "./contract-instance.js";
import { RpcClient } from "./rpc-client.js";
import { DEPLOY_NETWORK_PASSPHRASE, deployVault, renderDeploymentEnv, VaultDeployError, type DeployChain } from "./vault-deploy.js";

/** The command line of `scripts/deploy-vault.mjs`. Everything it touches is passed in, so a test can run it without a network. */

export const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
export const DEFAULT_WASM_PATH = "contracts/vault/target/wasm32v1-none/release/muxpay_vault.wasm";
export const DEFAULT_OUT_PATH = ".env.vault";
export const DEFAULT_SECRET_FILE = ".env.deploy";
export const SECRET_VARIABLE = "MUXPAY_DEPLOYER_SECRET";

export const DEPLOY_HELP = `Deploys a MuxPayVault on Stellar testnet and checks it against the build.

Usage:
  ${SECRET_VARIABLE}=<seed> node scripts/deploy-vault.mjs --owner G... --operator G... --treasury G... [options]

The deployer's secret seed is read from the environment variable ${SECRET_VARIABLE}, or from an untracked env file
(default ${DEFAULT_SECRET_FILE} when it exists). It pays the fees and is never printed or written. It is not the owner.

Options:
  --owner <address>       Vault owner (G... or C...). Required.
  --operator <address>    Vault operator. Required.
  --treasury <address>    Where sweep sends funds. Required.
  --wasm <path>           Build output (default ${DEFAULT_WASM_PATH}).
  --expect-hash <hex>     Refuse to deploy unless the Wasm hashes to this SHA-256 (for example the one CI printed).
  --rpc-url <url>         Soroban RPC (default ${DEFAULT_RPC_URL}).
  --out <path>            Where the public result goes (default ${DEFAULT_OUT_PATH}, which git ignores).
  --env-file <path>       Env file holding ${SECRET_VARIABLE} (default ${DEFAULT_SECRET_FILE}).
  --overwrite             Replace --out when it exists. Without it, an existing file stops the run before anything is sent.
  -h, --help              This text.

Only testnet is supported.
`;

export interface DeployCliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface DeployCliOptions {
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  io: DeployCliIo;
  /** Test seams. By default both talk to the `--rpc-url`. */
  makeChain?: (rpcUrl: string) => DeployChain;
  makeReader?: (rpcUrl: string) => LedgerEntryReader;
}

const resolveFrom = (cwd: string, path: string): string => (isAbsolute(path) ? path : resolve(cwd, path));

function readSecret(options: DeployCliOptions, envFile: string | undefined): string | undefined {
  const fromEnvironment = options.env[SECRET_VARIABLE];
  if (fromEnvironment !== undefined && fromEnvironment !== "") return fromEnvironment;
  const path = resolveFrom(options.cwd, envFile ?? DEFAULT_SECRET_FILE);
  if (!existsSync(path)) return undefined;
  const value = parseEnv(readFileSync(path, "utf8"))[SECRET_VARIABLE];
  return value === undefined || value === "" ? undefined : value;
}

/** Returns the process exit code. */
export async function runDeployCli(options: DeployCliOptions): Promise<number> {
  let secret: string | undefined;
  // Anything that reaches the terminal passes through here, so even a message that quoted the seed could not show it.
  const scrub = (line: string): string => (secret === undefined ? line : line.split(secret).join("[secret]"));
  const out = (line: string): void => options.io.out(scrub(line));
  const err = (line: string): void => options.io.err(scrub(line));

  try {
    const { values } = parseArgs({
      args: [...options.argv],
      options: {
        owner: { type: "string" },
        operator: { type: "string" },
        treasury: { type: "string" },
        wasm: { type: "string" },
        "expect-hash": { type: "string" },
        "rpc-url": { type: "string" },
        out: { type: "string" },
        "env-file": { type: "string" },
        overwrite: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
    });
    if (values.help === true) {
      out(DEPLOY_HELP);
      return 0;
    }

    const { owner, operator, treasury } = values;
    if (owner === undefined || operator === undefined || treasury === undefined) {
      throw new VaultDeployError("invalid_input", "--owner, --operator and --treasury are all required.");
    }
    const seed = readSecret(options, values["env-file"]);
    if (seed === undefined) {
      throw new VaultDeployError("invalid_input", `No deployer key: set ${SECRET_VARIABLE} or put it in ${values["env-file"] ?? DEFAULT_SECRET_FILE}.`);
    }
    secret = seed;
    if (!StrKey.isValidEd25519SecretSeed(seed)) {
      throw new VaultDeployError("invalid_input", `${SECRET_VARIABLE} is not a Stellar secret seed.`);
    }
    const deployer = Keypair.fromSecret(seed);

    const wasmPath = resolveFrom(options.cwd, values.wasm ?? DEFAULT_WASM_PATH);
    if (!existsSync(wasmPath)) {
      throw new VaultDeployError("invalid_input", `No Wasm at ${wasmPath}. Build it first: scripts/vault-wasm-hash.sh`);
    }
    const outPath = resolveFrom(options.cwd, values.out ?? DEFAULT_OUT_PATH);
    if (existsSync(outPath) && values.overwrite !== true) {
      throw new VaultDeployError(
        "invalid_input",
        `${outPath} already exists and may hold the vault you deployed before. Move it, or pass --overwrite. Nothing was sent.`,
      );
    }

    const rpcUrl = values["rpc-url"] ?? DEFAULT_RPC_URL;
    const chain = options.makeChain?.(rpcUrl) ?? new rpc.Server(rpcUrl, { allowHttp: false });
    const reader = options.makeReader?.(rpcUrl) ?? new RpcClient({ endpoints: [rpcUrl] });

    out(`deployer ${deployer.publicKey()} on testnet via ${rpcUrl}`);
    const deployed = await deployVault({
      chain,
      reader,
      networkPassphrase: DEPLOY_NETWORK_PASSPHRASE,
      deployer,
      wasm: readFileSync(wasmPath),
      ...(values["expect-hash"] === undefined ? {} : { expectedWasmHash: values["expect-hash"] }),
      roles: { owner, operator, treasury },
      log: out,
    });

    writeFileSync(outPath, renderDeploymentEnv(deployed), { encoding: "utf8", flag: values.overwrite === true ? "w" : "wx" });
    out(`wrote ${outPath} (public values only)`);
    out(`add to MUXPAY_VAULT_WASM_HASHES: ${deployed.wasmHash}`);
    return 0;
  } catch (error) {
    err(`error: ${error instanceof Error ? error.message : "unexpected failure"}`);
    return 1;
  }
}
