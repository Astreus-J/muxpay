import { BEFORE_RESTART_AMOUNT, PLAIN_AMOUNT, UNISSUED_AMOUNT, WHILE_DOWN_AMOUNT } from "./beats.ts";
import type { Indexer } from "./beats.ts";
import { DEMO_CUSTOMERS, formatAmount } from "./scenario.ts";
import type { Log } from "./scenario.ts";

/**
 * The demo scenario as one command (QA-04): for each round, a database that did not exist a minute ago, the API, the indexer
 * and the worker started on it, then `setup`, `run` and `resilience` of the demo, then everything taken down again. The rounds
 * run one after the other and the first failure stops the whole thing. There is no retry of a round or of a step: the only
 * retry is at the single call to the Stellar node (`withNodeRetries` in chain.ts), so a flaky network cannot hide a real failure.
 *
 * This file is the order of things and the clean-up; what touches Postgres, Redis, processes and the chain is in `e2e-run.ts`
 * and comes in through `E2eDeps`, which is how the tests drive it.
 */

export const STEPS = ["setup", "run", "resilience"] as const;
export type StepName = (typeof STEPS)[number];

/** The files the demo scripts write at the repository root when they create a tenant. Either one would point a round at another database. */
export const TENANT_FILES = [".env.demo.tenant", ".env.demo.other"] as const;

/** A database and a Redis database that belong to one round. `dispose` removes what `create` made, whatever happened in between. */
export interface Scratch {
  /** `DATABASE_URL` and `REDIS_URL` of the round, and nothing else. */
  readonly env: Readonly<Record<string, string>>;
  dispose(): Promise<void>;
}

/** The three processes of one round. */
export interface Stack {
  readonly apiUrl: string;
  readonly indexer: Indexer;
  stop(): Promise<void>;
}

export interface E2eDeps {
  readonly out: Log;
  fileExists(name: string): boolean;
  removeFile(name: string): void;
  /** What each of the three payers holds of the demo asset, in base units. */
  payerBalances(): Promise<readonly [bigint, bigint, bigint]>;
  createScratch(): Promise<Scratch>;
  migrate(env: Readonly<Record<string, string>>): Promise<void>;
  startStack(env: Readonly<Record<string, string>>): Promise<Stack>;
  /** Runs one demo script in this process and answers its exit code. */
  /** How many payments the round's database holds. A clean database holds exactly what the round paid, so any more means events of an earlier round got in. */
  countPayments(env: Readonly<Record<string, string>>): Promise<number>;
  step(name: StepName, input: { env: Readonly<Record<string, string>>; apiUrl: string; indexer: Indexer }): Promise<number>;
  now(): number;
}

/** The payments the database holds after a step: the three customers' after `run`, and those plus two unattributed and two for the restart beat after `resilience`. */
export function expectedPayments(step: StepName): number | undefined {
  if (step === "run") return DEMO_CUSTOMERS.length;
  if (step === "resilience") return DEMO_CUSTOMERS.length + 2 + 2;
  return undefined;
}

/** What one round pays, per payer, in base units: the three customers, then the resilience beats (which use payers 1, 2 and 3 as `beats.ts` does). */
export function roundNeeds(): readonly [bigint, bigint, bigint] {
  const [alice, bob, carol] = DEMO_CUSTOMERS;
  return [alice.amount + BEFORE_RESTART_AMOUNT, bob.amount + WHILE_DOWN_AMOUNT, carol.amount + PLAIN_AMOUNT + UNISSUED_AMOUNT];
}

export interface Shortfall {
  readonly payer: number;
  readonly needs: bigint;
  readonly has: bigint;
}

export function shortfalls(balances: readonly [bigint, bigint, bigint], rounds: number): Shortfall[] {
  const needs = roundNeeds();
  const out: Shortfall[] = [];
  for (let index = 0; index < 3; index += 1) {
    const need = (needs[index] as bigint) * BigInt(rounds);
    const has = balances[index] as bigint;
    if (has < need) out.push({ payer: index + 1, needs: need, has });
  }
  return out;
}

export interface RoundResult {
  readonly round: number;
  readonly passed: boolean;
  readonly failedStep: string | undefined;
  readonly seconds: number;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function round(number: number, deps: E2eDeps): Promise<RoundResult> {
  const started = deps.now();
  let scratch: Scratch | undefined;
  let stack: Stack | undefined;
  let failedStep: string | undefined;
  let phase = "start-up";
  try {
    scratch = await deps.createScratch();
    deps.out("database    created, empty");
    await deps.migrate(scratch.env);
    deps.out("migrations  applied");
    stack = await deps.startStack(scratch.env);
    deps.out(`stack       api, indexer and worker up at ${stack.apiUrl}`);
    for (const name of STEPS) {
      deps.out("");
      deps.out(`--- round ${number}: ${name} ---`);
      phase = name;
      const code = await deps.step(name, { env: scratch.env, apiUrl: stack.apiUrl, indexer: stack.indexer });
      if (code !== 0) {
        failedStep = `${name} (exit code ${code})`;
        break;
      }
      const expected = expectedPayments(name);
      if (expected !== undefined) {
        const found = await deps.countPayments(scratch.env);
        if (found !== expected) {
          failedStep = `${name}: the database holds ${found} payments, a clean one holds ${expected} here (events of an earlier round got in, or a step paid twice)`;
          break;
        }
        deps.out(`check       ${found} payments in the database, as expected`);
      }
    }
  } catch (error) {
    failedStep = `${phase}: ${reason(error)}`;
  }
  // Clean-up always runs, each part on its own, so one failure cannot leave the others behind.
  const leftovers: string[] = [];
  const attempt = async (what: string, action: () => Promise<void> | void): Promise<void> => {
    try {
      await action();
    } catch (error) {
      leftovers.push(`${what}: ${reason(error)}`);
    }
  };
  if (stack !== undefined) await attempt("stopping the processes", () => stack?.stop());
  if (scratch !== undefined) await attempt("removing the database", () => scratch?.dispose());
  for (const file of TENANT_FILES) await attempt(`removing ${file}`, () => (deps.fileExists(file) ? deps.removeFile(file) : undefined));
  deps.out("");
  if (leftovers.length > 0) {
    deps.out(`clean-up    FAILED, left behind: ${leftovers.join("; ")}`);
    failedStep ??= "clean-up";
  } else {
    deps.out("clean-up    processes stopped, database dropped, tenant files removed");
  }
  return { round: number, passed: failedStep === undefined, failedStep, seconds: Math.round((deps.now() - started) / 1000) };
}

/**
 * Exit code 0 when every round passed. 1 when one failed, when a payer cannot cover the rounds (nothing is sent then), or when
 * a tenant file of an earlier run is in the way (nothing is touched then).
 */
export async function runE2e(deps: E2eDeps, options: { rounds: number }): Promise<number> {
  const { rounds } = options;
  if (!Number.isInteger(rounds) || rounds < 1) {
    deps.out("ERROR: --rounds must be a whole number, 1 or more.");
    return 1;
  }
  const inTheWay = TENANT_FILES.filter((file) => deps.fileExists(file));
  if (inTheWay.length > 0) {
    deps.out(
      `ERROR: ${inTheWay.join(" and ")} exist${inTheWay.length === 1 ? "s" : ""}: the demo scripts would use that key on the new empty database and fail. Move or delete ${inTheWay.length === 1 ? "it" : "them"} first (a key kept there belongs to your own demo database).`,
    );
    return 1;
  }
  const lacking = shortfalls(await deps.payerBalances(), rounds);
  if (lacking.length > 0) {
    deps.out(`ERROR: the payers cannot pay ${rounds} round${rounds === 1 ? "" : "s"}, so nothing was sent:`);
    for (const item of lacking) deps.out(`  payer ${item.payer} needs ${formatAmount(item.needs)} MUXUSD and holds ${formatAmount(item.has)} MUXUSD`);
    deps.out("Fund them with the demo asset first (scripts/testnet-setup.sh tops each one up).");
    return 1;
  }
  const results: RoundResult[] = [];
  for (let number = 1; number <= rounds; number += 1) {
    deps.out("");
    deps.out(`=== round ${number} of ${rounds}: a clean database ===`);
    const result = await round(number, deps);
    results.push(result);
    if (!result.passed) break;
  }
  deps.out("");
  deps.out("Summary");
  for (const result of results) {
    deps.out(`  round ${result.round}: ${result.passed ? "passed" : `FAILED at ${result.failedStep ?? "unknown"}`} (${result.seconds} s)`);
  }
  const passed = results.length === rounds && results.every((result) => result.passed);
  deps.out(passed ? `E2E passed: ${rounds} round${rounds === 1 ? "" : "s"} in a row, each on a clean database.` : "E2E FAILED.");
  return passed ? 0 : 1;
}
