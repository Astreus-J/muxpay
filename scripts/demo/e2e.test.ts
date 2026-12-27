import { describe, expect, it } from "vitest";
import { BEFORE_RESTART_AMOUNT, PLAIN_AMOUNT, UNISSUED_AMOUNT, WHILE_DOWN_AMOUNT } from "./beats.ts";
import { TENANT_FILES, expectedPayments, roundNeeds, runE2e, shortfalls } from "./e2e.ts";
import type { E2eDeps, StepName } from "./e2e.ts";
import { UNIT } from "./scenario.ts";

const RICH = [1000n * UNIT, 1000n * UNIT, 1000n * UNIT] as const;

interface Script {
  files?: string[];
  balances?: readonly [bigint, bigint, bigint];
  codes?: Partial<Record<StepName, number[]>>;
  payments?: Partial<Record<StepName, number[]>>;
  throwIn?: Partial<Record<"createScratch" | "migrate" | "startStack" | "step" | "stop" | "dispose", string>>;
}

/** Everything the orchestration touches, recorded in order. */
function harness(script: Script = {}) {
  const events: string[] = [];
  const lines: string[] = [];
  const files = new Set(script.files ?? []);
  const stepRuns: Record<string, number> = {};
  let scratchCount = 0;
  let clock = 0;
  const maybeThrow = (key: keyof NonNullable<Script["throwIn"]>): void => {
    const message = script.throwIn?.[key];
    if (message !== undefined) throw new Error(message);
  };
  const deps: E2eDeps = {
    out: (line) => lines.push(line),
    fileExists: (name) => files.has(name),
    removeFile: (name) => {
      files.delete(name);
      events.push(`remove ${name}`);
    },
    payerBalances: () => Promise.resolve(script.balances ?? RICH),
    createScratch: () => {
      maybeThrow("createScratch");
      scratchCount += 1;
      const id = scratchCount;
      events.push(`create db ${id}`);
      return Promise.resolve({
        env: { DATABASE_URL: `postgres://db${id}`, REDIS_URL: `redis://r${id}` },
        dispose: () => {
          events.push(`drop db ${id}`);
          maybeThrow("dispose");
          return Promise.resolve();
        },
      });
    },
    migrate: (env) => {
      events.push(`migrate ${env.DATABASE_URL}`);
      maybeThrow("migrate");
      return Promise.resolve();
    },
    startStack: (env) => {
      events.push(`start ${env.DATABASE_URL}`);
      maybeThrow("startStack");
      return Promise.resolve({
        apiUrl: "http://127.0.0.1:3999",
        indexer: { stop: () => Promise.resolve(), start: () => Promise.resolve() },
        stop: () => {
          events.push("stop stack");
          maybeThrow("stop");
          return Promise.resolve();
        },
      });
    },
    countPayments: () => {
      const last = events.at(-1)?.split(" ")[0] as StepName | undefined;
      const queued = last === undefined ? undefined : script.payments?.[last]?.shift();
      return Promise.resolve(queued ?? (last === "run" ? 3 : 7));
    },
    step: (name, input) => {
      stepRuns[name] = (stepRuns[name] ?? 0) + 1;
      events.push(`${name} on ${input.env.DATABASE_URL}`);
      maybeThrow("step");
      const code = script.codes?.[name]?.shift() ?? 0;
      if (name === "setup" && code === 0) files.add(TENANT_FILES[0]); // setup writes the tenant key file
      return Promise.resolve(code);
    },
    now: () => (clock += 2000),
  };
  return { deps, events, lines, files, stepRuns };
}

describe("roundNeeds and shortfalls", () => {
  it("adds up what a round pays per payer: the customer's amount plus the payer's resilience beat", () => {
    expect(roundNeeds()).toEqual([25n * UNIT + BEFORE_RESTART_AMOUNT, 40n * UNIT + WHILE_DOWN_AMOUNT, (75n * UNIT) / 10n + PLAIN_AMOUNT + UNISSUED_AMOUNT]);
    expect(roundNeeds()).toEqual([270_000_000n, 430_000_000n, 115_000_000n]);
  });

  it("multiplies by the rounds and names only the payers that fall short", () => {
    expect(shortfalls([540_000_000n, 860_000_000n, 230_000_000n], 2)).toEqual([]);
    expect(shortfalls([539_999_999n, 860_000_000n, 229_999_999n], 2)).toEqual([
      { payer: 1, needs: 540_000_000n, has: 539_999_999n },
      { payer: 3, needs: 230_000_000n, has: 229_999_999n },
    ]);
  });
});

describe("runE2e", () => {
  it("runs setup, run and resilience on a new database per round, takes each down, and passes", async () => {
    const h = harness();
    expect(await runE2e(h.deps, { rounds: 2 })).toBe(0);
    expect(h.events).toEqual([
      "create db 1",
      "migrate postgres://db1",
      "start postgres://db1",
      "setup on postgres://db1",
      "run on postgres://db1",
      "resilience on postgres://db1",
      "stop stack",
      "drop db 1",
      "remove .env.demo.tenant",
      "create db 2",
      "migrate postgres://db2",
      "start postgres://db2",
      "setup on postgres://db2",
      "run on postgres://db2",
      "resilience on postgres://db2",
      "stop stack",
      "drop db 2",
      "remove .env.demo.tenant",
    ]);
    expect(h.lines.at(-1)).toBe("E2E passed: 2 rounds in a row, each on a clean database.");
    expect(h.files.size).toBe(0);
  });

  it("stops at the first failing step, runs no later step or round, and still cleans up", async () => {
    const h = harness({ codes: { run: [1] } });
    expect(await runE2e(h.deps, { rounds: 2 })).toBe(1);
    expect(h.stepRuns).toEqual({ setup: 1, run: 1 });
    expect(h.events.slice(-3)).toEqual(["stop stack", "drop db 1", "remove .env.demo.tenant"]);
    expect(h.lines.join("\n")).toContain("round 1: FAILED at run (exit code 1)");
    expect(h.lines.at(-1)).toBe("E2E FAILED.");
  });

  it("fails a round whose database holds more payments than the round paid, and says why", async () => {
    const h = harness({ payments: { run: [7] } });
    expect(await runE2e(h.deps, { rounds: 2 })).toBe(1);
    expect(h.stepRuns).toEqual({ setup: 1, run: 1 });
    expect(h.lines.join("\n")).toContain("the database holds 7 payments, a clean one holds 3 here");
    expect(h.events.slice(-3)).toEqual(["stop stack", "drop db 1", "remove .env.demo.tenant"]);
  });

  it("fails a round whose database holds fewer payments than the round paid", async () => {
    const h = harness({ payments: { resilience: [6] } });
    expect(await runE2e(h.deps, { rounds: 1 })).toBe(1);
    expect(h.lines.join("\n")).toContain("resilience: the database holds 6 payments, a clean one holds 7 here");
  });

  it("expects 3 payments after run and 7 after resilience, and nothing after setup", () => {
    expect([expectedPayments("setup"), expectedPayments("run"), expectedPayments("resilience")]).toEqual([undefined, 3, 7]);
  });

  it("does not retry a failed step or round: a flake in the scenario is a failure", async () => {
    const h = harness({ codes: { resilience: [1, 0] } });
    expect(await runE2e(h.deps, { rounds: 1 })).toBe(1);
    expect(h.stepRuns.resilience).toBe(1);
  });

  it.each(["createScratch", "migrate", "startStack"] as const)("an error while %s fails the round and takes down what was made", async (where) => {
    const h = harness({ throwIn: { [where]: "boom" } });
    expect(await runE2e(h.deps, { rounds: 1 })).toBe(1);
    expect(h.lines.join("\n")).toContain("FAILED at start-up: boom");
    expect(h.stepRuns).toEqual({});
    const made = h.events.includes("create db 1");
    expect(h.events.includes("drop db 1")).toBe(made);
    expect(h.events.includes("stop stack")).toBe(false); // no stack was returned, so there is none to stop
  });

  it("names the step when a script throws instead of returning a code", async () => {
    const h = harness({ throwIn: { step: "the API said no" } });
    expect(await runE2e(h.deps, { rounds: 1 })).toBe(1);
    expect(h.lines.join("\n")).toContain("FAILED at setup: the API said no");
  });

  it("a clean-up that fails fails the run even when every step passed, and the other clean-up still happens", async () => {
    const h = harness({ throwIn: { stop: "port still busy" } });
    expect(await runE2e(h.deps, { rounds: 1 })).toBe(1);
    expect(h.events).toContain("drop db 1");
    expect(h.events).toContain("remove .env.demo.tenant");
    expect(h.lines.join("\n")).toContain("left behind: stopping the processes: port still busy");
    expect(h.lines.at(-1)).toBe("E2E FAILED.");
  });

  it("refuses to start with a tenant file in the way, and touches nothing", async () => {
    const h = harness({ files: [".env.demo.other"] });
    expect(await runE2e(h.deps, { rounds: 1 })).toBe(1);
    expect(h.events).toEqual([]);
    expect(h.files.has(".env.demo.other")).toBe(true);
    expect(h.lines.join("\n")).toContain(".env.demo.other exists");
  });

  it("refuses when a payer cannot cover every round, before any database or payment", async () => {
    const h = harness({ balances: [10n * UNIT, 1000n * UNIT, 1000n * UNIT] });
    expect(await runE2e(h.deps, { rounds: 1 })).toBe(1);
    expect(h.events).toEqual([]);
    expect(h.lines.join("\n")).toContain("payer 1 needs 27 MUXUSD and holds 10 MUXUSD");
    expect(h.lines.join("\n")).toContain("nothing was sent");
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses %s rounds", async (rounds) => {
    const h = harness();
    expect(await runE2e(h.deps, { rounds })).toBe(1);
    expect(h.events).toEqual([]);
  });
});
