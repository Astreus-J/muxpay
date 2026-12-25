import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { MuxPay, MuxPayError } from "@muxpay/sdk";
import { rpc } from "@stellar/stellar-sdk";
import { testnetChain, secretFromStellarCli } from "./chain.ts";
import { DemoError, loadDemoConfig, readEnvFile } from "./config.ts";
import type { DemoConfig, EnvFile } from "./config.ts";
import { ALL_BEATS, isolationBeat, replayBeat, restartBeat, unattributedBeat } from "./beats.ts";
import type { BeatName, BeatResult, Database, Indexer } from "./beats.ts";
import { postgresDatabase } from "./database.ts";
import { prepare, renderEvidence, runScenario } from "./scenario.ts";
import { tailPayments } from "./tail.ts";
import type { Log } from "./scenario.ts";

export const TENANT_FILE = ".env.demo.tenant";
export const DEFAULT_API_URL = "http://localhost:3000";
export const DEMO_TENANT_NAME = "acme-pay";
export const OTHER_TENANT_FILE = ".env.demo.other";
export const OTHER_TENANT_NAME = "other-co";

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
  readonly seedTenant?: (env: Readonly<Record<string, string | undefined>>, name: string) => string;
  readonly makeMux?: (apiUrl: string, apiKey: string) => MuxPay;
  readonly makeChain?: (config: DemoConfig) => ReturnType<typeof testnetChain>;
  readonly makeDb?: (databaseUrl: string) => Database;
  readonly makeIndexer?: (commands: { stop: string; start: string }) => Indexer;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** Stops the live feed (Ctrl-C). */
  readonly signal?: AbortSignal;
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
export function seedCommandArgs(script: string, name: string = DEMO_TENANT_NAME): string[] {
  return [script, "--name", name, "--scopes", "read,write,admin", "--operator", "demo-setup"];
}

/** `seed-tenant` prints the key last, on a line of its own. */
export function keyFromSeedOutput(output: string): string {
  const key = output.trim().split("\n").at(-1)?.trim();
  if (key === undefined || !key.startsWith("mpk_")) throw new DemoError("The seed command did not print an API key.");
  return key;
}

/** Runs the API's own `seed-tenant` command and takes the key from its output. */
function seedWithApiCli(root: string): (env: Readonly<Record<string, string | undefined>>, name: string) => string {
  return (env, name) => {
    const script = join(root, "apps/api/dist/cli/seed-tenant.js");
    if (!existsSync(script)) throw new DemoError("The API is not built. Run: npm run build -w @muxpay/api");
    const out = execFileSync(process.execPath, seedCommandArgs(script, name), {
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
      apiKey = (ctx.seedTenant ?? seedWithApiCli(ctx.root))(ctx.env, DEMO_TENANT_NAME);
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

const FEED_USAGE = `Usage: node scripts/demo/feed.ts [--api-url <url>] [--interval <seconds>] [--history <n>] [--once]

A live feed of the demo tenant's payments in the terminal (the fallback of the dashboard, issue DM-05): it reads GET /v1/payments
through the SDK and prints each payment as the indexer records it, with the customer, the amount, the ledger and the explorer link,
and again when a payment changes status. Needs only the read scope and the key of the demo tenant (MUXPAY_API_KEY or ${TENANT_FILE}).
  --interval <seconds>  how often to ask the API (default 2)
  --history <n>         how many existing payments to show first (default 5; 0 for none)
  --once                print what is there and stop
Ctrl-C stops it.`;

const RESILIENCE_USAGE = `Usage: node scripts/demo/resilience.ts [--only <beats>] [--again] [--api-url <url>] [--wait-seconds <n>]
         [--indexer-stop <command> --indexer-start <command>] [--replay-from-ledger <n>]

The resilience beats of docs/demo/demo-plan.md, step 12. Run scripts/demo/run.ts first. Beats (--only takes a comma list; all by default):
  unattributed  a transfer to the vault's plain C... address and one to a W... with an id the vault never issued: two unattributed payments
  restart       a payment, the indexer stopped, a payment made while it is down, the indexer started: two payments, nothing doubled
  replay        the indexer stopped, its cursor moved back to the first payment's ledger, started again: the same rows and payments
  isolation     a second tenant (${OTHER_TENANT_NAME}, key kept in ${OTHER_TENANT_FILE}) asks for the first one's records: 404
restart and replay stop and start the indexer with the commands you give (run through sh -c; or DEMO_INDEXER_STOP and DEMO_INDEXER_START),
for example: --indexer-stop "docker compose stop indexer" --indexer-start "docker compose start indexer".
They also read the database: DATABASE_URL is needed, and replay writes one thing, the stopped indexer's cursor.
A beat that sends payments does not send them again when they are already recorded; --again repeats them.`;

function shellIndexer(commands: { stop: string; start: string }): Indexer {
  const run = (command: string, what: string): Promise<void> => {
    try {
      execFileSync("sh", ["-c", command], { stdio: ["ignore", "ignore", "pipe"] });
    } catch {
      throw new DemoError(`The command that should ${what} the indexer failed: ${command}`);
    }
    return Promise.resolve();
  };
  return { stop: () => run(commands.stop, "stop"), start: () => run(commands.start, "start") };
}

function parseBeats(text: string | undefined): BeatName[] {
  if (text === undefined) return [...ALL_BEATS];
  const names = text.split(",").map((name) => name.trim());
  const unknown = names.filter((name) => !ALL_BEATS.includes(name as BeatName));
  if (unknown.length > 0) throw new DemoError(`Unknown beat: ${unknown.join(", ")}. The beats are ${ALL_BEATS.join(", ")}.`);
  return ALL_BEATS.filter((beat) => names.includes(beat));
}

/** The second tenant's key: from its file, or a new tenant seeded now and kept in the file. */
function otherTenantKey(ctx: CliContext, apiUrl: string): string {
  const path = join(ctx.root, OTHER_TENANT_FILE);
  const known = existsSync(path) ? readEnvFile(path, "").MUXPAY_API_KEY : undefined;
  if (known !== undefined && known !== "") return known;
  ctx.io.out(`No key for the second tenant in ${OTHER_TENANT_FILE}: creating the tenant "${OTHER_TENANT_NAME}".`);
  const key = (ctx.seedTenant ?? seedWithApiCli(ctx.root))(ctx.env, OTHER_TENANT_NAME);
  writeFileSync(
    path,
    `# The second demo tenant's API key (isolation beat). A secret of the local demo: git ignores it.\nMUXPAY_API_URL=${apiUrl}\nMUXPAY_API_KEY=${key}\n`,
    { mode: 0o600 },
  );
  chmodSync(path, 0o600);
  return key;
}

export async function runFeed(ctx: CliContext): Promise<number> {
  try {
    const { values } = parseArgs({
      args: [...ctx.argv],
      options: {
        "api-url": { type: "string" },
        interval: { type: "string" },
        history: { type: "string" },
        once: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help === true) {
      ctx.io.out(FEED_USAGE);
      return 0;
    }
    const seconds = values.interval === undefined ? 2 : Number(values.interval);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new DemoError("--interval must be a positive number of seconds.");
    const history = values.history === undefined ? 5 : Number(values.history);
    if (!Number.isInteger(history) || history < 0) throw new DemoError("--history must be a whole number, 0 or more.");
    const settings = apiSettings(ctx, values["api-url"]);
    if (settings.apiKey === undefined)
      throw new DemoError(`No API key: run scripts/demo/setup.ts first (it keeps the key in ${TENANT_FILE}), or set MUXPAY_API_KEY.`);
    const mux = (ctx.makeMux ?? ((url, key) => new MuxPay({ baseUrl: url, apiKey: key })))(settings.apiUrl, settings.apiKey);
    const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    ctx.io.out(`Payments of the tenant at ${settings.apiUrl}`);
    await tailPayments(
      { mux, out: ctx.io.out, err: ctx.io.err, sleep, now: ctx.now ?? Date.now },
      { intervalMs: seconds * 1000, history, once: values.once === true, ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) },
    );
    return 0;
  } catch (error) {
    return explain(error, ctx.io);
  }
}

export async function runResilience(ctx: CliContext): Promise<number> {
  let db: Database | undefined;
  try {
    const { values } = parseArgs({
      args: [...ctx.argv],
      options: {
        "api-url": { type: "string" },
        again: { type: "boolean" },
        only: { type: "string" },
        "wait-seconds": { type: "string" },
        "indexer-stop": { type: "string" },
        "indexer-start": { type: "string" },
        "replay-from-ledger": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help === true) {
      ctx.io.out(RESILIENCE_USAGE);
      return 0;
    }
    const beats = parseBeats(values.only);
    const waitSeconds = values["wait-seconds"] === undefined ? 180 : Number(values["wait-seconds"]);
    if (!Number.isFinite(waitSeconds) || waitSeconds <= 0) throw new DemoError("--wait-seconds must be a positive number.");
    const fromLedger = values["replay-from-ledger"] === undefined ? undefined : Number(values["replay-from-ledger"]);
    if (fromLedger !== undefined && (!Number.isInteger(fromLedger) || fromLedger < 1)) throw new DemoError("--replay-from-ledger must be a ledger number.");
    const touchesIndexer = beats.includes("restart") || beats.includes("replay");
    const stop = values["indexer-stop"] ?? ctx.env.DEMO_INDEXER_STOP;
    const start = values["indexer-start"] ?? ctx.env.DEMO_INDEXER_START;
    if (touchesIndexer && (stop === undefined || start === undefined)) {
      throw new DemoError(
        "The restart and replay beats need --indexer-stop and --indexer-start (or DEMO_INDEXER_STOP and DEMO_INDEXER_START): the commands that stop and start your indexer.",
      );
    }
    const databaseUrl = ctx.env.DATABASE_URL;
    if (touchesIndexer && (databaseUrl === undefined || databaseUrl === ""))
      throw new DemoError("The restart and replay beats read the database: set DATABASE_URL.");

    const config = load(ctx);
    const settings = apiSettings(ctx, values["api-url"]);
    if (settings.apiKey === undefined) throw new DemoError(`No API key: run scripts/demo/setup.ts first (it keeps the key in ${TENANT_FILE}).`);
    const makeMux = ctx.makeMux ?? ((url, key) => new MuxPay({ baseUrl: url, apiKey: key }));
    const mux = makeMux(settings.apiUrl, settings.apiKey);
    const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const chain = (ctx.makeChain ?? ((c: DemoConfig) => testnetChain(c, { node: new rpc.Server(c.rpcUrl), secretFor: secretFromStellarCli, sleep })))(config);
    if (touchesIndexer) db = (ctx.makeDb ?? ((url: string) => postgresDatabase(url)))(databaseUrl ?? "");
    const indexer: Indexer = touchesIndexer
      ? (ctx.makeIndexer ?? shellIndexer)({ stop: stop ?? "", start: start ?? "" })
      : { stop: () => Promise.resolve(), start: () => Promise.resolve() };
    const unused: Database = {
      counts: () => Promise.reject(new DemoError("This beat does not read the database.")),
      cursors: () => Promise.reject(new DemoError("This beat does not read the database.")),
      rewind: () => Promise.reject(new DemoError("This beat does not read the database.")),
      close: () => Promise.resolve(),
    };
    const deps = { chain, sleep, now: ctx.now ?? Date.now, log: ctx.io.out, waitMs: waitSeconds * 1000, pollMs: 2000, db: db ?? unused, indexer };

    const prepared = await prepare(mux, config, ctx.io.out);
    const results: BeatResult[] = [];
    for (const beat of beats) {
      ctx.io.out("");
      ctx.io.out(`== ${beat} ==`);
      if (beat === "unattributed") results.push(await unattributedBeat(mux, config, prepared, deps, { again: values.again === true }));
      if (beat === "restart") results.push(await restartBeat(mux, config, prepared, deps, { again: values.again === true }));
      if (beat === "replay") results.push(await replayBeat(mux, deps, { fromLedger }));
      if (beat === "isolation") results.push(await isolationBeat(mux, makeMux(settings.apiUrl, otherTenantKey(ctx, settings.apiUrl)), prepared, ctx.io.out));
    }
    ctx.io.out("");
    ctx.io.out("Evidence");
    for (const result of results) {
      ctx.io.out(`${result.name}`);
      for (const line of result.lines) ctx.io.out(`  ${line}`);
    }
    ctx.io.out("");
    ctx.io.out("All resilience beats passed.");
    return 0;
  } catch (error) {
    return explain(error, ctx.io);
  } finally {
    await db?.close();
  }
}

export type { EnvFile };
