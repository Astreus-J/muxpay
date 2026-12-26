import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_OUT_PATH, DEFAULT_WASM_PATH, DEPLOY_HELP, runDeployCli, SECRET_VARIABLE, type DeployCliOptions } from "./vault-deploy-cli.js";
import { CONTRACT_ID, FakeChain, ROLES, WASM, WASM_HASH, fakeReader, type FakeChainOptions } from "./vault-deploy.testing.js";

let dir: string;
let seed: string;
let stdout: string[];
let stderr: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deploy-cli-"));
  mkdirSync(join(dir, "contracts/vault/target/wasm32v1-none/release"), { recursive: true });
  writeFileSync(join(dir, DEFAULT_WASM_PATH), WASM);
  seed = Keypair.random().secret();
  stdout = [];
  stderr = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const roleArgs = ["--owner", ROLES.owner, "--operator", ROLES.operator, "--treasury", ROLES.treasury];

function cli(argv: string[], extra: { env?: Record<string, string | undefined>; chain?: FakeChainOptions; reader?: string | null } = {}) {
  const chain = new FakeChain(extra.chain);
  const options: DeployCliOptions = {
    argv,
    env: extra.env ?? { [SECRET_VARIABLE]: seed },
    cwd: dir,
    io: { out: (line) => stdout.push(line), err: (line) => stderr.push(line) },
    makeChain: () => chain.asChain(),
    makeReader: () => fakeReader(extra.reader === undefined ? WASM_HASH : extra.reader),
  };
  return { chain, run: () => runDeployCli(options) };
}

const everythingPrinted = (): string => [...stdout, ...stderr].join("\n");

describe("runDeployCli", () => {
  it("prints the help and sends nothing", async () => {
    const { chain, run } = cli(["--help"]);
    expect(await run()).toBe(0);
    expect(stdout.join("\n")).toBe(DEPLOY_HELP);
    expect(stdout.join("\n")).toContain(SECRET_VARIABLE);
    expect(chain.sent).toHaveLength(0);
  });

  it("deploys, writes the public result and says what to put on the allow-list", async () => {
    const { chain, run } = cli(roleArgs);
    expect(await run()).toBe(0);
    expect(chain.sent.map((s) => s.kind)).toEqual(["upload", "create", "init"]);

    expect(DEFAULT_OUT_PATH).toBe(".env.vault");
    const written = readFileSync(join(dir, ".env.vault"), "utf8");
    expect(written).toContain(`VAULT_CONTRACT_ID=${CONTRACT_ID}`);
    expect(written).toContain(`VAULT_WASM_SHA256=${WASM_HASH}`);
    expect(stdout).toContain(`add to MUXPAY_VAULT_WASM_HASHES: ${WASM_HASH}`);
    expect(stdout).toContain(`wrote ${join(dir, DEFAULT_OUT_PATH)} (public values only)`);
    expect(stderr).toEqual([]);
  });

  it("never prints or writes the deployer's seed", async () => {
    const { run } = cli(roleArgs);
    await run();
    const files = readFileSync(join(dir, DEFAULT_OUT_PATH), "utf8");
    for (const text of [everythingPrinted(), files]) expect(text).not.toContain(seed);
    // The public key of the deployer is fine to show, and is shown.
    expect(stdout[0]).toBe(`deployer ${Keypair.fromSecret(seed).publicKey()} on testnet via https://soroban-testnet.stellar.org`);
  });

  it("hides the seed even from an error that quotes it", async () => {
    const { run } = cli(roleArgs, { chain: { explodeWith: new Error(`node said no to ${seed}`) } });
    expect(await run()).toBe(1);
    expect(stderr).toEqual(["error: node said no to [secret]"]);
    expect(everythingPrinted()).not.toContain(seed);
    expect(existsSync(join(dir, DEFAULT_OUT_PATH))).toBe(false);
  });

  it("reads the seed from an untracked env file when the environment has none", async () => {
    writeFileSync(join(dir, ".env.deploy"), `# deployer\n${SECRET_VARIABLE}=${seed}\n`);
    const { chain, run } = cli(roleArgs, { env: {} });
    expect(await run()).toBe(0);
    expect(chain.sent).toHaveLength(3);
    expect(everythingPrinted()).not.toContain(seed);
  });

  it("takes the seed from a file given with --env-file, and the environment wins over a file", async () => {
    const other = Keypair.random();
    writeFileSync(join(dir, "elsewhere.env"), `${SECRET_VARIABLE}=${other.secret()}\n`);
    const fromFile = cli([...roleArgs, "--env-file", "elsewhere.env"], { env: {} });
    expect(await fromFile.run()).toBe(0);
    expect(stdout[0]).toContain(other.publicKey());

    stdout = [];
    rmSync(join(dir, DEFAULT_OUT_PATH));
    const both = cli([...roleArgs, "--env-file", "elsewhere.env"]);
    expect(await both.run()).toBe(0);
    expect(stdout[0]).toContain(Keypair.fromSecret(seed).publicKey());
  });

  it("stops before sending anything when there is no deployer key", async () => {
    const { chain, run } = cli(roleArgs, { env: {} });
    expect(await run()).toBe(1);
    expect(stderr[0]).toContain(`No deployer key: set ${SECRET_VARIABLE}`);
    expect(chain.sent).toHaveLength(0);
  });

  it("stops when the key is not a secret seed, without repeating what was given", async () => {
    for (const bad of ["not-a-seed", Keypair.random().publicKey(), `${seed}x`]) {
      stderr = [];
      const { chain, run } = cli(roleArgs, { env: { [SECRET_VARIABLE]: bad } });
      expect(await run()).toBe(1);
      expect(stderr).toEqual([`error: ${SECRET_VARIABLE} is not a Stellar secret seed.`]);
      expect(everythingPrinted()).not.toContain(bad);
      expect(chain.sent).toHaveLength(0);
    }
  });

  it("needs the three roles", async () => {
    for (const missing of ["--owner", "--operator", "--treasury"]) {
      stderr = [];
      const args = [...roleArgs];
      args.splice(args.indexOf(missing), 2);
      const { chain, run } = cli(args);
      expect(await run()).toBe(1);
      expect(stderr[0]).toContain("--owner, --operator and --treasury are all required");
      expect(chain.sent).toHaveLength(0);
    }
  });

  it("reports an option it does not know instead of ignoring it", async () => {
    const { chain, run } = cli([...roleArgs, "--network-passphrase", "Public Global Stellar Network ; September 2015"]);
    expect(await run()).toBe(1);
    expect(stderr[0]).toMatch(/^error: /);
    expect(chain.sent).toHaveLength(0);
  });

  it("stops when the wasm has not been built, and says how to build it", async () => {
    rmSync(join(dir, DEFAULT_WASM_PATH));
    const { chain, run } = cli(roleArgs);
    expect(await run()).toBe(1);
    expect(stderr[0]).toContain("scripts/vault-wasm-hash.sh");
    expect(chain.sent).toHaveLength(0);
  });

  it("checks the wasm given with --wasm, not the default one", async () => {
    writeFileSync(join(dir, "other.wasm"), "other bytes");
    const { chain, run } = cli([...roleArgs, "--wasm", "other.wasm", "--expect-hash", WASM_HASH]);
    expect(await run()).toBe(1);
    expect(stderr[0]).toContain("hashes to");
    expect(chain.sent).toHaveLength(0);
  });

  it("refuses to deploy a wasm that is not the expected one, and sends nothing", async () => {
    const { chain, run } = cli([...roleArgs, "--expect-hash", "ab".repeat(32)]);
    expect(await run()).toBe(1);
    expect(stderr[0]).toContain(WASM_HASH);
    expect(chain.sent).toHaveLength(0);
    expect(existsSync(join(dir, DEFAULT_OUT_PATH))).toBe(false);
  });

  it("deploys when the wasm is the expected one", async () => {
    const { chain, run } = cli([...roleArgs, "--expect-hash", WASM_HASH]);
    expect(await run()).toBe(0);
    expect(chain.sent).toHaveLength(3);
  });

  it("does not touch the record of an earlier deployment, and sends nothing, unless told to", async () => {
    writeFileSync(join(dir, DEFAULT_OUT_PATH), "VAULT_CONTRACT_ID=CPREVIOUS\n");
    const refused = cli(roleArgs);
    expect(await refused.run()).toBe(1);
    expect(stderr[0]).toContain("already exists");
    expect(stderr[0]).toContain("--overwrite");
    expect(refused.chain.sent).toHaveLength(0);
    expect(readFileSync(join(dir, DEFAULT_OUT_PATH), "utf8")).toBe("VAULT_CONTRACT_ID=CPREVIOUS\n");

    const allowed = cli([...roleArgs, "--overwrite"]);
    expect(await allowed.run()).toBe(0);
    expect(readFileSync(join(dir, DEFAULT_OUT_PATH), "utf8")).toContain(`VAULT_CONTRACT_ID=${CONTRACT_ID}`);
  });

  it("writes to the path given with --out", async () => {
    const { run } = cli([...roleArgs, "--out", "nested.env"]);
    expect(await run()).toBe(0);
    expect(readFileSync(join(dir, "nested.env"), "utf8")).toContain(CONTRACT_ID);
    expect(existsSync(join(dir, DEFAULT_OUT_PATH))).toBe(false);
  });

  it("writes nothing and exits 1 when the vault was initialized by someone else", async () => {
    const thief = Keypair.random().publicKey();
    const { run } = cli(roleArgs, { chain: { alreadyInitializedBy: { owner: thief, operator: thief, treasury: thief } } });
    expect(await run()).toBe(1);
    expect(stderr[0]).toContain("do not register or fund");
    expect(existsSync(join(dir, DEFAULT_OUT_PATH))).toBe(false);
  });

  it("writes nothing when the ledger shows other code than the build", async () => {
    const { run } = cli(roleArgs, { reader: "ef".repeat(32) });
    expect(await run()).toBe(1);
    expect(existsSync(join(dir, DEFAULT_OUT_PATH))).toBe(false);
  });

  it("shows an unexpected failure as a line, not as a stack", async () => {
    const { run } = cli(roleArgs, { chain: { explodeWith: new Error("socket hang up") } });
    expect(await run()).toBe(1);
    expect(stderr).toEqual(["error: socket hang up"]);
  });
});
