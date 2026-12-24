import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { MuxPay, MuxPayError } from "@muxpay/sdk";
import { rpc } from "@stellar/stellar-sdk";
import { testnetChain, secretFromStellarCli } from "./chain.ts";
import { DemoError, loadDemoConfig, readEnvFile } from "./config.ts";
import type { DemoConfig, EnvFile } from "./config.ts";
import { prepare, renderEvidence, runScenario } from "./scenario.ts";
import type { Log } from "./scenario.ts";

export const TENANT_FILE = ".env.demo.tenant";
export const DEFAULT_API_URL = "http://localhost:3000";
export const DEMO_TENANT_NAME = "acme-pay";

export interface Io {
  readonly out: Log;
  readonly err: Log;
}

export interface CliContext {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The root of the repository: where `.env.demo`, `.env.vault` and the tenant file live. */
  readonly root: string;
  readonly io: Io;
  /** Seams for tests. */
  readonly seedTenant?: (env: Readonly<Record<string, string | undefined>>) => string;
  readonly makeMux?: (apiUrl: string, apiKey: string) => MuxPay;
  readonly makeChain?: (config: DemoConfig) => ReturnType<typeof testnetChain>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const SETUP_USAGE = `Usage: node scripts/demo/setup.ts [--api-url <url>]

Prepares the demo (docs/demo/demo-plan.md, steps 1 to 4), and can be run again: it looks before it creates.
  1. Takes the demo tenant's API key from MUXPAY_API_KEY or ${TENANT_FILE}; with neither, creates the tenant "${DEMO_TENANT_NAME}"
     (needs DATABASE_URL and API_KEY_PEPPER, and the API built: npm run build -w @muxpay/api) and keeps its key in ${TENANT_FILE},
     which git ignores. The key is never printed.
  2. Registers the demo asset and the vault from .env.vault, and lets the vault hold the asset.
  3. Creates the customers alice, bob and carol and one destination (a W... address) each on the vault.
Needs the API running (default ${DEFAULT_API_URL}, MUXPAY_API_URL or --api-url) with the vault's Wasm hash in MUXPAY_VAULT_WASM_HASHES.`;

const RUN_USAGE = `Usage: node scripts/demo/run.ts [--api-url <url>] [--again] [--wait-seconds <n>]

Sends the three testnet payments (docs/demo/demo-plan.md, step 5), waits for the indexer, checks that each payment is confirmed
and attributed to the customer who paid, and prints the evidence. Run scripts/demo/setup.ts first.
A customer who already has a confirmed payment of the demo amount is not paid again; --again sends another round.
The payers' keys are read from the Stellar CLI keystore for each payment and never printed.`;

function parseKeyFile(root: string): Record<string, string | undefined> {
  const path = join(root, TENANT_FILE);
  return existsSync(path) ? { ...readEnvFile(path, "") } : {};
}

function apiSettings(ctx: CliContext, flag: string | undefined): { apiUrl: string; apiKey: string | undefined } {
  const file = parseKeyFile(ctx.root);
  return {
    apiUrl: flag ?? ctx.env.MUXPAY_API_URL ?? file.MUXPAY_API_URL ?? DEFAULT_API_URL,
    apiKey: ctx.env.MUXPAY_API_KEY ?? file.MUXPAY_API_KEY,
  };
}

/** The arguments of the API's `seed-tenant` command: the registry routes need the `admin` scope on top of `write`. */
export function seedCommandArgs(script: string): string[] {
  return [script, "--name", DEMO_TENANT_NAME, "--scopes", "read,write,admin", "--operator", "demo-setup"];
}

/** `seed-tenant` prints the key last, on a line of its own. */
export function keyFromSeedOutput(output: string): string {
  const key = output.trim().split("\n").at(-1)?.trim();
  if (key === undefined || !key.startsWith("mpk_")) throw new DemoError("The seed command did not print an API key.");
  return key;
}

/** Runs the API's own `seed-tenant` command and takes the key from its output. */
function seedWithApiCli(root: string): (env: Readonly<Record<string, string | undefined>>) => string {
  return (env) => {
    const script = join(root, "apps/api/dist/cli/seed-tenant.js");
    if (!existsSync(script)) throw new DemoError("The API is not built. Run: npm run build -w @muxpay/api");
    const out = execFileSync(process.execPath, seedCommandArgs(script), {
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return keyFromSeedOutput(out);
  };
}

function explain(error: unknown, io: Io): number {
  if (error instanceof DemoError) {
    io.err(`ERROR: ${error.message}`);
    return 1;
  }
  if (error instanceof MuxPayError) {
    io.err(`ERROR: the API call failed: ${error.message}`);
    return 1;
  }
  io.err(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  return 1;
}

function load(ctx: CliContext): DemoConfig {
  return loadDemoConfig(
    readEnvFile(join(ctx.root, ".env.demo"), "Run scripts/testnet-setup.sh first."),
    readEnvFile(join(ctx.root, ".env.vault"), "Deploy the vault first: node scripts/deploy-vault.mjs (see docs/operations/deployment.md)."),
  );
}

export async function runSetup(ctx: CliContext): Promise<number> {
  try {
    const { values } = parseArgs({ args: [...ctx.argv], options: { "api-url": { type: "string" }, help: { type: "boolean", short: "h" } } });
    if (values.help === true) {
      ctx.io.out(SETUP_USAGE);
      return 0;
    }
    const config = load(ctx);
    const settings = apiSettings(ctx, values["api-url"]);
    let apiKey = settings.apiKey;
    if (apiKey === undefined) {
      ctx.io.out(`No API key in MUXPAY_API_KEY or ${TENANT_FILE}: creating the tenant "${DEMO_TENANT_NAME}".`);
      apiKey = (ctx.seedTenant ?? seedWithApiCli(ctx.root))(ctx.env);
      const path = join(ctx.root, TENANT_FILE);
      writeFileSync(
        path,
        `# The demo tenant's API key. A secret of the local demo: git ignores it, never share it.\nMUXPAY_API_URL=${settings.apiUrl}\nMUXPAY_API_KEY=${apiKey}\n`,
        { mode: 0o600 },
      );
      chmodSync(path, 0o600);
      ctx.io.out(`Kept the key in ${TENANT_FILE} (not printed).`);
    }
    const mux = (ctx.makeMux ?? ((url, key) => new MuxPay({ baseUrl: url, apiKey: key })))(settings.apiUrl, apiKey);
    await prepare(mux, config, ctx.io.out);
    ctx.io.out("Setup done. Next: node scripts/demo/run.ts");
    return 0;
  } catch (error) {
    return explain(error, ctx.io);
  }
}

export async function runDemo(ctx: CliContext): Promise<number> {
  try {
    const { values } = parseArgs({
      args: [...ctx.argv],
      options: { "api-url": { type: "string" }, again: { type: "boolean" }, "wait-seconds": { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help === true) {
      ctx.io.out(RUN_USAGE);
      return 0;
    }
    const waitSeconds = values["wait-seconds"] === undefined ? 120 : Number(values["wait-seconds"]);
    if (!Number.isFinite(waitSeconds) || waitSeconds <= 0) throw new DemoError("--wait-seconds must be a positive number.");
    const config = load(ctx);
    const settings = apiSettings(ctx, values["api-url"]);
    if (settings.apiKey === undefined) throw new DemoError(`No API key: run scripts/demo/setup.ts first (it keeps the key in ${TENANT_FILE}).`);
    const mux = (ctx.makeMux ?? ((url, key) => new MuxPay({ baseUrl: url, apiKey: key })))(settings.apiUrl, settings.apiKey);
    const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const chain = (ctx.makeChain ?? ((c: DemoConfig) => testnetChain(c, { node: new rpc.Server(c.rpcUrl), secretFor: secretFromStellarCli, sleep })))(config);

    const prepared = await prepare(mux, config, ctx.io.out);
    const evidence = await runScenario(
      mux,
      config,
      prepared,
      { chain, sleep, now: ctx.now ?? Date.now, log: ctx.io.out, waitMs: waitSeconds * 1000, pollMs: 2000 },
      { again: values.again === true },
    );
    for (const line of renderEvidence(evidence)) ctx.io.out(line);
    ctx.io.out("Three payments confirmed and attributed to the customers who paid.");
    return 0;
  } catch (error) {
    return explain(error, ctx.io);
  }
}

export type { EnvFile };
