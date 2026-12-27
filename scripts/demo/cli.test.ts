import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StrKey } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keyFromSeedOutput, OTHER_TENANT_FILE, runDemo, runResilience, runSetup, seedCommandArgs, TENANT_FILE } from "./cli.ts";
import type { CliContext } from "./cli.ts";
import { FakeApi, FakeChain, FakeDatabase, FakeIndexer } from "./fake-api.testing.ts";
import type { FakeIndexerOptions } from "./fake-api.testing.ts";

const DEMO_ENV = [
  "DEMO_NETWORK=testnet",
  "DEMO_RPC_URL=https://rpc.invalid",
  "DEMO_ASSET_CODE=MUXUSD",
  "DEMO_ASSET_ISSUER=GISSUER",
  "DEMO_ASSET_SAC_ID=CSAC",
  "DEMO_PAYER_1_ADDRESS=GPAYER1",
  "DEMO_PAYER_1_IDENTITY=muxpay-demo-payer-1",
  "DEMO_PAYER_2_ADDRESS=GPAYER2",
  "DEMO_PAYER_2_IDENTITY=muxpay-demo-payer-2",
  "DEMO_PAYER_3_ADDRESS=GPAYER3",
  "DEMO_PAYER_3_IDENTITY=muxpay-demo-payer-3",
].join("\n");
const VAULT_ENV = "VAULT_NETWORK=testnet\nVAULT_CONTRACT_ID=CAVAULT\n";
const SEEDED_KEY = "mpk_seeded_key_that_must_never_be_printed";

let root: string;
let out: string[];
let err: string[];
let seeded: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "muxpay-demo-"));
  writeFileSync(join(root, ".env.demo"), DEMO_ENV);
  writeFileSync(join(root, ".env.vault"), VAULT_ENV);
  out = [];
  err = [];
  seeded = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function context(api: FakeApi, overrides: Partial<CliContext> = {}): CliContext {
  return {
    argv: [],
    env: {},
    root,
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    seedTenant: () => {
      seeded += 1;
      return SEEDED_KEY;
    },
    makeMux: (_url, key) => api.mux(key),
    makeChain: () => new FakeChain(api),
    sleep: () => Promise.resolve(),
    now: () => 0,
    ...overrides,
  };
}

describe("setup", () => {
  it("creates the tenant when there is no key, keeps the key in an ignored file readable by its owner only, and never prints it", async () => {
    const api = new FakeApi();
    expect(await runSetup(context(api))).toBe(0);

    expect(seeded).toBe(1);
    const path = join(root, TENANT_FILE);
    expect(readFileSync(path, "utf8")).toContain(`MUXPAY_API_KEY=${SEEDED_KEY}`);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect([...out, ...err].join("\n")).not.toContain(SEEDED_KEY);
    expect(api.customers.map((c) => c.externalId)).toEqual(["alice", "bob", "carol"]);
    expect(out.at(-1)).toMatch(/Setup done/);
  });

  it("reuses the key of the file on the second run: no new tenant, no new records", async () => {
    const api = new FakeApi();
    await runSetup(context(api));
    expect(await runSetup(context(api))).toBe(0);
    expect(seeded).toBe(1);
    expect({ customers: api.customers.length, destinations: api.destinations.length, vaults: api.vaults.length, assets: api.assets.length }).toEqual({
      customers: 3,
      destinations: 3,
      vaults: 1,
      assets: 1,
    });
  });

  it("uses MUXPAY_API_KEY from the environment and then writes no file", async () => {
    const api = new FakeApi();
    expect(await runSetup(context(api, { env: { MUXPAY_API_KEY: "mpk_from_env" } }))).toBe(0);
    expect(seeded).toBe(0);
    expect(existsSync(join(root, TENANT_FILE))).toBe(false);
    expect(new Set(api.authorizations)).toEqual(new Set(["Bearer mpk_from_env"]));
  });

  it("explains what to run when the vault was not deployed, and creates nothing", async () => {
    rmSync(join(root, ".env.vault"));
    const api = new FakeApi();
    expect(await runSetup(context(api))).toBe(1);
    expect(err.join("\n")).toMatch(/\.env\.vault not found\. Deploy the vault first: node scripts\/deploy-vault\.mjs/);
    expect(seeded).toBe(0);
    expect(api.requests).toEqual([]);
  });

  it("prints its usage", async () => {
    expect(await runSetup(context(new FakeApi(), { argv: ["--help"] }))).toBe(0);
    expect(out.join("\n")).toMatch(/Usage: node scripts\/demo\/setup\.ts/);
  });
});

describe("the tenant seed command", () => {
  it("asks for the read, write and admin scopes: registering a vault or an asset needs admin", () => {
    const args = seedCommandArgs("/x/seed-tenant.js");
    expect(args[0]).toBe("/x/seed-tenant.js");
    expect(args[args.indexOf("--scopes") + 1]?.split(",")).toEqual(["read", "write", "admin"]);
    expect(args[args.indexOf("--name") + 1]).toBe("acme-pay");
  });

  it("takes the key from the last line of its output, and refuses output that has none", () => {
    const output = "tenant_id  1\nkey_id     2\nscopes     read,write,admin\n\nAPI key (shown once, store it now):\nmpk_abc123\n";
    expect(keyFromSeedOutput(output)).toBe("mpk_abc123");
    expect(() => keyFromSeedOutput("tenant_id  1\nscopes     read\n")).toThrow(/did not print an API key/);
    expect(() => keyFromSeedOutput("")).toThrow(/did not print an API key/);
  });
});

describe("run", () => {
  it("pays the three customers, prints the evidence and exits 0", async () => {
    const api = new FakeApi();
    await runSetup(context(api));
    out.length = 0;

    expect(await runDemo(context(api))).toBe(0);
    expect(api.payments.map((p) => p.status)).toEqual(["confirmed", "confirmed", "confirmed"]);
    const text = out.join("\n");
    expect(text).toContain("Evidence (testnet, MUXUSD)");
    expect(text).toContain("Three payments confirmed and attributed to the customers who paid.");
    expect(text).not.toContain("mpk_");
  });

  it("run twice leaves three payments, not six, and still exits 0", async () => {
    const api = new FakeApi();
    await runSetup(context(api));
    await runDemo(context(api));
    expect(await runDemo(context(api))).toBe(0);
    expect(api.payments).toHaveLength(3);
  });

  it("--again pays a second round", async () => {
    const api = new FakeApi();
    await runSetup(context(api));
    await runDemo(context(api));
    expect(await runDemo(context(api, { argv: ["--again"] }))).toBe(0);
    expect(api.payments).toHaveLength(6);
  });

  it("works from the key setup kept, with no key in the environment", async () => {
    const api = new FakeApi();
    await runSetup(context(api));
    await runDemo(context(api));
    expect(new Set(api.authorizations.slice(-5))).toEqual(new Set([`Bearer ${SEEDED_KEY}`]));
  });

  it("exits 1 with the reason when a payment is not attributed to who paid", async () => {
    const api = new FakeApi();
    await runSetup(context(api));
    err.length = 0;
    expect(await runDemo(context(api, { makeChain: () => new FakeChain(api, { unattributed: true }) }))).toBe(1);
    expect(err.join("\n")).toMatch(/ERROR: Payment .* for alice: status is unattributed/);
  });

  it("asks for setup when there is no API key, and sends nothing", async () => {
    const api = new FakeApi();
    expect(await runDemo(context(api))).toBe(1);
    expect(err.join("\n")).toMatch(/No API key: run scripts\/demo\/setup\.ts first/);
    expect(api.requests).toEqual([]);
  });

  it("refuses a wait that is not a positive number", async () => {
    const api = new FakeApi();
    expect(await runDemo(context(api, { argv: ["--wait-seconds", "0"], env: { MUXPAY_API_KEY: "mpk_x" } }))).toBe(1);
    expect(err.join("\n")).toMatch(/--wait-seconds must be a positive number/);
  });

  it("prints its usage", async () => {
    expect(await runDemo(context(new FakeApi(), { argv: ["-h"] }))).toBe(0);
    expect(out.join("\n")).toMatch(/Usage: node scripts\/demo\/run\.ts/);
  });
});

describe("resilience", () => {
  const VAULT = StrKey.encodeContract(Buffer.alloc(32, 9));
  const ARGV = ["--indexer-stop", "stop-it", "--indexer-start", "start-it"];

  /** The demo as run.ts leaves it, and the seams of the resilience command around one fake stack. */
  async function demoStack(indexerOptions: FakeIndexerOptions = {}) {
    writeFileSync(join(root, ".env.vault"), `VAULT_NETWORK=testnet\nVAULT_CONTRACT_ID=${VAULT}\n`);
    const api = new FakeApi();
    const indexer = new FakeIndexer(api, indexerOptions);
    const db = new FakeDatabase(api, indexer);
    const commands: { stop: string; start: string }[] = [];
    const seeded: string[] = [];
    const base = {
      seedTenant: (_env: unknown, name: string) => {
        seeded.push(name);
        return name === "other-co" ? api.otherTenantKey : SEEDED_KEY;
      },
      makeChain: () => new FakeChain(api, { indexer }),
      makeDb: () => db,
      makeIndexer: (given: { stop: string; start: string }) => {
        commands.push(given);
        return indexer;
      },
    };
    expect(await runSetup(context(api, base))).toBe(0);
    expect(await runDemo(context(api, base))).toBe(0);
    out.length = 0;
    return { api, indexer, db, commands, seeded, base, run: (overrides: Partial<CliContext>) => runResilience(context(api, { ...base, ...overrides })) };
  }

  it("runs the four beats, keeps the second tenant's key in a private file, never prints a key and closes the database", async () => {
    const { api, db, commands, seeded, run } = await demoStack();
    expect(await run({ argv: ARGV, env: { DATABASE_URL: "postgres://unused" } })).toBe(0);

    expect(commands).toEqual([{ stop: "stop-it", start: "start-it" }]);
    expect(seeded).toEqual(["acme-pay", "other-co"]);
    const path = join(root, OTHER_TENANT_FILE);
    expect(readFileSync(path, "utf8")).toContain(`MUXPAY_API_KEY=${api.otherTenantKey}`);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const text = [...out, ...err].join("\n");
    expect(text).not.toContain(SEEDED_KEY);
    expect(text).not.toContain(api.otherTenantKey);
    for (const beat of ["unattributed", "restart", "replay", "isolation"]) expect(text).toContain(`== ${beat} ==`);
    expect(out.at(-1)).toBe("All resilience beats passed.");
    expect(api.payments.filter((p) => p.status === "unattributed")).toHaveLength(2);
    expect(db.closed).toBe(true);
    expect(err).toEqual([]);
  });

  it("run twice sends nothing the second time and seeds no second tenant again", async () => {
    const { api, seeded, run } = await demoStack();
    expect(await run({ argv: ARGV, env: { DATABASE_URL: "postgres://unused" } })).toBe(0);
    const payments = api.payments.length;
    expect(await run({ argv: ARGV, env: { DATABASE_URL: "postgres://unused" } })).toBe(0);
    expect(api.payments).toHaveLength(payments);
    expect(seeded).toEqual(["acme-pay", "other-co"]);
  });

  it("--only isolation needs no database and no indexer commands", async () => {
    const { commands, run } = await demoStack();
    expect(await run({ argv: ["--only", "isolation"] })).toBe(0);
    expect(commands).toEqual([]);
    expect(out.join("\n")).not.toContain("== replay ==");
  });

  it("takes the stop and start commands from the environment", async () => {
    const { commands, run } = await demoStack();
    const env = { DATABASE_URL: "postgres://unused", DEMO_INDEXER_STOP: "env-stop", DEMO_INDEXER_START: "env-start" };
    expect(await run({ argv: ["--only", "replay"], env })).toBe(0);
    expect(commands).toEqual([{ stop: "env-stop", start: "env-start" }]);
  });

  it.each([
    [["--only", "restart"], { DATABASE_URL: "postgres://unused" }, /need --indexer-stop and --indexer-start/],
    [["--only", "replay", "--indexer-stop", "a", "--indexer-start", "b"], {}, /set DATABASE_URL/],
    [["--only", "nothing"], {}, /Unknown beat: nothing\. The beats are unattributed, restart, replay, isolation/],
    [["--wait-seconds", "0"], {}, /--wait-seconds must be a positive number/],
    [["--only", "replay", "--replay-from-ledger", "abc"], {}, /--replay-from-ledger must be a ledger number/],
  ])("refuses %j before it sends or changes anything", async (argv, env, message) => {
    const { api, run } = await demoStack();
    const payments = api.payments.length;
    expect(await run({ argv, env })).toBe(1);
    expect(err.join("\n")).toMatch(message);
    expect(api.payments).toHaveLength(payments);
  });

  it("asks for setup when there is no API key", async () => {
    const { run } = await demoStack();
    rmSync(join(root, TENANT_FILE));
    expect(await run({ argv: ["--only", "isolation"] })).toBe(1);
    expect(err.join("\n")).toMatch(/run scripts\/demo\/setup.ts first/);
  });

  it("exits 1 with the reason when a beat fails, and still closes the database", async () => {
    const { db, run } = await demoStack({ ignoresStop: true });
    expect(await run({ argv: ["--only", "restart", ...ARGV], env: { DATABASE_URL: "postgres://unused" } })).toBe(1);
    expect(err.join("\n")).toMatch(/did not stop it/);
    expect(db.closed).toBe(true);
  });

  it("prints its usage", async () => {
    const api = new FakeApi();
    expect(await runResilience(context(api, { argv: ["--help"] }))).toBe(0);
    expect(out.join("\n")).toMatch(/Usage: node scripts\/demo\/resilience.ts/);
  });
});
