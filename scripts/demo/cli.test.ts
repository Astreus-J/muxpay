import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keyFromSeedOutput, runDemo, runSetup, seedCommandArgs, TENANT_FILE } from "./cli.ts";
import type { CliContext } from "./cli.ts";
import { FakeApi, FakeChain } from "./fake-api.testing.ts";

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
