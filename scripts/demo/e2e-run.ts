// The demo scenario as one command, end to end (issue QA-04): `npm run demo:e2e`. The order of things is in e2e.ts (tested);
// this file is what touches Postgres, Redis, processes and the Stellar CLI, so it is checked by running it, not by unit tests.
import { execFile, execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { rpc } from "@stellar/stellar-sdk";
import { Pool } from "pg";
import { runDemo, runResilience, runSetup } from "./cli.ts";
import type { CliContext } from "./cli.ts";
import { DemoError, loadDemoConfig, readEnvFile } from "./config.ts";
import type { DemoConfig } from "./config.ts";
import { runE2e } from "./e2e.ts";
import type { E2eDeps, Scratch, Stack, StepName } from "./e2e.ts";
import {
  createDatabaseSql,
  dropDatabaseSql,
  flushCommands,
  parseBalance,
  redisDatabase,
  redisUrlFor,
  scratchDatabaseName,
  scratchDatabaseUrl,
  assertLoopback,
} from "./e2e-infra.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const API_DIR = join(ROOT, "apps/api");

const USAGE = `Usage: npm run demo:e2e -- [--rounds <n>]

Runs the demo scenario end to end (docs/demo/demo-plan.md) on Stellar testnet, \`--rounds\` times in a row (default 2). Each round:
a new empty Postgres database, the API, the indexer and the worker started on it, setup.ts, run.ts and resilience.ts, then
everything stopped and removed. Exit code 0 only when every round passed. A failed step is not retried; only a call to the
Stellar node that throws is (3 tries).

Needs: DATABASE_URL of a Postgres on this machine whose user can create databases, REDIS_URL of a Redis on this machine
(default redis://127.0.0.1:6379; its database E2E_REDIS_DB, 15 by default, is flushed), the API and packages built
(npm run build), the demo accounts and vault (.env.demo, .env.vault) and enough of the demo asset in the three payers: a round
pays 27, 43 and 11.5 MUXUSD from payers 1, 2 and 3 (seven transfers). It checks that before it sends anything.
The tenant files .env.demo.tenant and .env.demo.other must not exist (they belong to another database).`;

const out = (line: string): void => {
  // eslint-disable-next-line no-console -- the output is the interface of this command
  console.log(line);
};
const err = (line: string): void => {
  // eslint-disable-next-line no-console -- the output is the interface of this command
  console.error(line);
};
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function need(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new DemoError(`${name} is not set. It must name a server on this machine (see --help).`);
  return value;
}

function loadConfig(): DemoConfig {
  return loadDemoConfig(
    readEnvFile(join(ROOT, ".env.demo"), "Run scripts/testnet-setup.sh first."),
    readEnvFile(join(ROOT, ".env.vault"), "Deploy the vault first: node scripts/deploy-vault.mjs (see docs/operations/deployment.md)."),
  );
}

/** Sends raw commands to a Redis on this machine and waits for one reply line per command. */
function redisSend(redisUrl: string, commands: readonly string[]): Promise<void> {
  const url = assertLoopback(redisUrl, "REDIS_URL");
  return new Promise((done, fail) => {
    const socket = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port === "" ? 6379 : url.port) });
    let replies = "";
    socket.setTimeout(5000, () => socket.destroy(new Error("Redis did not answer in 5 s.")));
    socket.on("error", fail);
    socket.on("connect", () => socket.write(commands.join("")));
    socket.on("data", (chunk) => {
      replies += chunk.toString();
      const lines = replies.split("\r\n").filter((line) => line !== "");
      const bad = lines.find((line) => line.startsWith("-"));
      if (bad !== undefined) {
        socket.destroy();
        fail(new DemoError(`Redis refused: ${bad.slice(0, 80)}`));
      } else if (lines.length >= commands.length) {
        socket.end();
        done();
      }
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = net.createServer();
    server.on("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => done(port));
    });
  });
}

function onceExited(child: ChildProcess): Promise<void> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) done();
    else child.once("exit", () => done());
  });
}

async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const timeout = sleep(15_000).then(() => "late" as const);
  if ((await Promise.race([onceExited(child).then(() => "done" as const), timeout])) === "late") {
    child.kill("SIGKILL");
    await onceExited(child);
  }
}

function logTail(path: string, lines = 25): string {
  try {
    return readFileSync(path, "utf8").split("\n").slice(-lines).join("\n");
  } catch {
    return "(no log)";
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { rounds: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help === true) {
    out(USAGE);
    return 0;
  }
  const rounds = values.rounds === undefined ? 2 : Number(values.rounds);

  const adminUrl = need("DATABASE_URL");
  assertLoopback(adminUrl, "DATABASE_URL");
  const redisBase = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
  const redisUrl = redisUrlFor(redisBase, redisDatabase(process.env.E2E_REDIS_DB));
  const config = loadConfig();
  const vaultEnv = readEnvFile(join(ROOT, ".env.vault"), "");
  const wasmHash = vaultEnv.VAULT_WASM_SHA256;
  if (wasmHash === undefined || wasmHash === "")
    throw new DemoError(".env.vault has no VAULT_WASM_SHA256: the API refuses a vault whose Wasm hash it was not told to trust.");
  for (const built of ["dist/main.js", "dist/indexer.js", "dist/worker.js", "dist/cli/seed-tenant.js"]) {
    if (!existsSync(join(API_DIR, built))) throw new DemoError(`apps/api/${built} is missing. Run: npm run build`);
  }

  // Secrets of this run only: made here, kept in memory, never written to a file or printed.
  const pepper = randomBytes(32).toString("hex");
  const encryptionKey = randomBytes(32).toString("base64");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !["METRICS_PORT", "MUXPAY_API_KEY", "MUXPAY_API_URL", "DEMO_INDEXER_STOP", "DEMO_INDEXER_START", "PORT"].includes(key))
      base[key] = value;
  }
  const admin = new Pool({ connectionString: adminUrl, max: 1, connectionTimeoutMillis: 5000 });
  const logDir = mkdtempSync(join(tmpdir(), "muxpay-e2e-"));
  const node = new rpc.Server(config.rpcUrl);

  const deps: E2eDeps = {
    out,
    fileExists: (name) => existsSync(join(ROOT, name)),
    removeFile: (name) => unlinkSync(join(ROOT, name)),
    async payerBalances() {
      const read = (index: number): bigint => {
        const payer = config.payers[index];
        if (payer === undefined) throw new DemoError("The demo needs three payers.");
        for (let attempt = 1; ; attempt += 1) {
          try {
            const stdout = execFileSync(
              "stellar",
              [
                "contract",
                "invoke",
                "--id",
                config.assetSacId,
                "--network",
                "testnet",
                "--source",
                payer.identity,
                "--send=no",
                "--",
                "balance",
                "--id",
                payer.address,
              ],
              { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, STELLAR_NO_UPDATE_CHECK: "1" } },
            );
            return parseBalance(stdout);
          } catch (error) {
            if (attempt >= 3) throw error;
          }
        }
      };
      return Promise.resolve([read(0), read(1), read(2)] as const);
    },
    async createScratch(): Promise<Scratch> {
      const name = scratchDatabaseName(randomBytes(8).toString("hex"));
      await admin.query(createDatabaseSql(name));
      try {
        await redisSend(redisUrl, flushCommands(redisUrl));
      } catch (error) {
        await admin.query(dropDatabaseSql(name));
        throw error;
      }
      return {
        env: { DATABASE_URL: scratchDatabaseUrl(adminUrl, name), REDIS_URL: redisUrl },
        async dispose() {
          const failures: string[] = [];
          try {
            await admin.query(dropDatabaseSql(name));
          } catch (error) {
            failures.push(`database ${name}: ${error instanceof Error ? error.message : String(error)}`);
          }
          try {
            await redisSend(redisUrl, flushCommands(redisUrl));
          } catch (error) {
            failures.push(`redis: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (failures.length > 0) throw new Error(failures.join("; "));
        },
      };
    },
    migrate: (env) =>
      new Promise((done, fail) => {
        execFile("npm", ["run", "db:migrate", "-w", "@muxpay/api"], { cwd: ROOT, env: { ...base, ...env }, encoding: "utf8" }, (error, _stdout, stderr) => {
          if (error === null) done();
          else fail(new DemoError(`The migrations failed: ${stderr.split("\n").slice(-6).join(" | ")}`));
        });
      }),
    async startStack(env): Promise<Stack> {
      const port = await freePort();
      const apiUrl = `http://127.0.0.1:${port}`;
      const latest = await node.getLatestLedger();
      const childEnv: Record<string, string> = {
        ...base,
        ...env,
        PORT: String(port),
        API_KEY_PEPPER: pepper,
        APP_ENCRYPTION_KEY: encryptionKey,
        STELLAR_NETWORK: "testnet",
        MUXPAY_VAULT_WASM_HASHES: wasmHash,
        // The ledger the node is at now, not a few below it: the previous round's events are in the ledgers just behind, and a
        // clean database must not read them (they would be booked as unattributed, and the beats would skip their own sends).
        INDEXER_START_LEDGER: String(latest.sequence),
      };
      const children = new Map<string, ChildProcess>();
      const launch = (name: string, script: string): void => {
        const logPath = join(logDir, `${name}.log`);
        const fd = openSync(logPath, "a");
        const child = spawn(process.execPath, [script], { cwd: API_DIR, env: childEnv, stdio: ["ignore", fd, fd] });
        closeSync(fd);
        children.set(name, child);
      };
      const stack: Stack = {
        apiUrl,
        indexer: {
          async stop() {
            const child = children.get("indexer");
            if (child !== undefined) await terminate(child);
          },
          start() {
            launch("indexer", "dist/indexer.js");
            return Promise.resolve();
          },
        },
        async stop() {
          await Promise.all([...children.values()].map((child) => terminate(child)));
        },
      };
      launch("api", "dist/main.js");
      launch("indexer", "dist/indexer.js");
      launch("worker", "dist/worker.js");
      const api = children.get("api");
      const deadline = Date.now() + 60_000;
      for (;;) {
        if (api === undefined || api.exitCode !== null) {
          await stack.stop();
          throw new DemoError(`The API exited while starting. Its log:\n${logTail(join(logDir, "api.log"))}`);
        }
        try {
          if ((await fetch(`${apiUrl}/health/live`)).ok) break;
        } catch {
          // not listening yet
        }
        if (Date.now() > deadline) {
          await stack.stop();
          throw new DemoError(`The API did not answer on ${apiUrl} in 60 s. Its log:\n${logTail(join(logDir, "api.log"))}`);
        }
        await sleep(500);
      }
      return stack;
    },
    async countPayments(env) {
      const pool = new Pool({ connectionString: env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000 });
      try {
        const result = await pool.query("SELECT count(*)::int AS n FROM payments");
        return Number((result.rows[0] as { n: number }).n);
      } finally {
        await pool.end();
      }
    },
    async step(name: StepName, input) {
      const env: Record<string, string | undefined> = { ...base, ...input.env, API_KEY_PEPPER: pepper, APP_ENCRYPTION_KEY: encryptionKey };
      const common = { env, root: ROOT, io: { out, err }, makeIndexer: () => input.indexer } satisfies Omit<CliContext, "argv">;
      if (name === "setup") return runSetup({ ...common, argv: ["--api-url", input.apiUrl] });
      if (name === "run") return runDemo({ ...common, argv: ["--api-url", input.apiUrl, "--wait-seconds", "120"] });
      return runResilience({
        ...common,
        argv: ["--api-url", input.apiUrl, "--indexer-stop", "e2e-owned", "--indexer-start", "e2e-owned", "--wait-seconds", "180"],
      });
    },
    now: () => Date.now(),
  };

  let code = 1;
  try {
    code = await runE2e(deps, { rounds });
  } finally {
    await admin.end();
    if (code === 0 || readdirSync(logDir).length === 0) rmSync(logDir, { recursive: true, force: true });
    else out(`Logs of the API, indexer and worker of the last round: ${logDir}`);
  }
  return code;
}

try {
  process.exitCode = await main();
} catch (error) {
  err(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
