import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  ContractInstanceError,
  deriveSacContractId,
  readContractInstance,
  RpcUnavailableError,
  type ContractInstance,
  type ContractInstanceLookup,
  type SacAsset,
} from "@muxpay/stellar";
import { StrKey } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../app.module.js";
import { createTenantKey, type SeededKey } from "../auth/seed.js";
import { configureApp } from "../bootstrap.js";
import { createLogger } from "../common/logging.js";
import { testConfig } from "../common/test-config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { PrismaAssetRegistry } from "../indexer/prisma-asset-registry.js";
import { RATE_LIMIT_STORE } from "../rate-limit/rate-limit.js";
import { READ_CONTRACT, type ReadContract } from "./registry.tokens.js";

const PEPPER = "registry-test-pepper-0123456789abcdef";
const TRUSTED_HASH = "ab".repeat(32);
const UNTRUSTED_HASH = "cd".repeat(32);

// The vault that scripts/deploy-vault.mjs deployed on the testnet from the C-03 build: its instance entry as the node answered it.
const DEPLOYED_VAULT = JSON.parse(readFileSync(new URL("../../../../packages/stellar/fixtures/vault-instance-testnet.json", import.meta.url), "utf8")) as {
  contractId: string;
  wasmHash: string;
  response: Awaited<ReturnType<Parameters<typeof readContractInstance>[0]["getLedgerEntries"]>>;
};
const LEDGER = 4_242_424;

const newContractId = (): string => StrKey.encodeContract(randomBytes(32));
const issuer = (): string => StrKey.encodeEd25519PublicKey(randomBytes(32));

/** What the node says about each contract, and what was asked of it. */
class FakeChain {
  readonly contracts = new Map<string, ContractInstance>();
  readonly reads: string[] = [];
  failure: Error | undefined;

  readonly read: ReadContract = (contractId) => {
    this.reads.push(contractId);
    if (this.failure !== undefined) return Promise.reject(this.failure);
    const lookup: ContractInstanceLookup = { instance: this.contracts.get(contractId) ?? null, latestLedger: LEDGER };
    return Promise.resolve(lookup);
  };

  sac(asset: { code: string; issuer: string } | "native" = { code: "USDC", issuer: issuer() }, decimals = 7): string {
    const wrapped: SacAsset = asset === "native" ? { type: "native" } : { type: "credit", ...asset };
    const id = deriveSacContractId(wrapped, "testnet"); // a SAC has the one id its asset has on its network
    this.contracts.set(id, { kind: "stellar_asset", asset: wrapped, decimals });
    return id;
  }

  vault(wasmHash = TRUSTED_HASH): string {
    const id = newContractId();
    this.contracts.set(id, { kind: "wasm", wasmHash });
    return id;
  }
}

interface Running {
  app: INestApplication;
  base: string;
  chain: FakeChain;
  logs: string[];
  /** Every rate-limit bucket a request was counted in, in order. */
  buckets: string[];
  keys: Record<string, SeededKey>;
}

let db: TestDatabase;
let strict: Running;
let lenient: Running;

async function start(overrides: { ALLOW_UNVERIFIED_VAULTS: boolean }): Promise<Running> {
  const chain = new FakeChain();
  const logs: string[] = [];
  const buckets: string[] = [];
  const config = testConfig({
    PORT: 0,
    LOG_LEVEL: "debug",
    DATABASE_URL: db.url,
    API_KEY_PEPPER: PEPPER,
    MUXPAY_VAULT_WASM_HASHES: [TRUSTED_HASH, DEPLOYED_VAULT.wasmHash],
    ...overrides,
  });
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(LOGGER)
    .useValue(createLogger("debug", stream))
    .overrideProvider(PG_POOL)
    .useValue({ query: vi.fn().mockResolvedValue({}), end: vi.fn() })
    .overrideProvider(REDIS_CLIENT)
    .useValue({ ping: vi.fn().mockResolvedValue("PONG"), quit: vi.fn() })
    .overrideProvider(RATE_LIMIT_STORE)
    .useValue({
      hit: (bucket: string, windowMs: number) => {
        buckets.push(bucket);
        return Promise.resolve({ count: 1, resetMs: windowMs });
      },
    })
    .overrideProvider(READ_CONTRACT)
    .useValue(chain.read)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${(app.getHttpServer() as { address(): AddressInfo }).address().port}`;
  const keys: Record<string, SeededKey> = {};
  keys["a"] = await createTenantKey(db.prisma, PEPPER, { name: "tenant-a", scopes: ["read", "write", "admin"] });
  keys["aWrite"] = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"].tenantId, scopes: ["read", "write"] });
  keys["aRead"] = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"].tenantId, scopes: ["read"] });
  keys["b"] = await createTenantKey(db.prisma, PEPPER, { name: "tenant-b", scopes: ["read", "write", "admin"] });
  return { app, base, chain, logs, buckets, keys };
}

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  strict = await start({ ALLOW_UNVERIFIED_VAULTS: false });
  lenient = await start({ ALLOW_UNVERIFIED_VAULTS: true });
}, 120_000);

afterAll(async () => {
  await strict?.app.close();
  await lenient?.app.close();
  if (db) await db.drop();
});

const key = (running: Running, name: string): string => running.keys[name]?.key ?? "";

const call = (running: Running, path: string, init: { method?: string; as?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  fetch(`${running.base}/v1${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.as === undefined ? {} : { authorization: `Bearer ${key(running, init.as)}` }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

type Body = Record<string, unknown>;
const json = async (res: Response): Promise<Body> => (await res.json()) as Body;
const registerAsset = (running: Running, sacContractId: string, as = "a") =>
  call(running, "/assets", { method: "POST", as, body: { network: "testnet", sacContractId } });
const registerVault = (running: Running, contractId: string, as = "a") =>
  call(running, "/vaults", { method: "POST", as, body: { network: "testnet", contractId } });
const enable = (running: Running, vaultId: string, assetId: string, as = "a") =>
  call(running, `/vaults/${vaultId}/assets`, { method: "POST", as, body: { assetId } });

describe.skipIf(!shouldRunDatabaseTests)("rate limit of the routes that read the chain", { tags: ["integration"] }, () => {
  const strictBuckets = (): string[] => strict.buckets.filter((bucket) => bucket.startsWith("strict:"));

  it("counts POST /v1/assets and POST /v1/vaults against the strict per-key limit", async () => {
    strict.buckets.length = 0;
    expect((await registerAsset(strict, strict.chain.sac())).status).toBe(201);
    expect(strictBuckets()).toEqual([`strict:${strict.keys["a"]?.keyId}`]);

    strict.buckets.length = 0;
    expect((await registerVault(strict, strict.chain.vault())).status).toBe(201);
    expect(strictBuckets()).toEqual([`strict:${strict.keys["a"]?.keyId}`]);
  });

  it("does not put a plain read of the list under the strict limit", async () => {
    strict.buckets.length = 0;
    expect((await call(strict, "/assets", { as: "aRead" })).status).toBe(200);
    expect(strict.buckets.length).toBeGreaterThan(0);
    expect(strictBuckets()).toEqual([]);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("POST /v1/assets", { tags: ["integration"] }, () => {
  it("registers a SAC and takes its code, issuer and decimals from the chain, not from the request", async () => {
    const asset = { code: "EURC", issuer: issuer() };
    const id = strict.chain.sac(asset);
    const res = await call(strict, "/assets", {
      method: "POST",
      as: "a",
      body: { network: "testnet", sacContractId: id, code: "EVIL", issuer: "nobody", decimals: 0 },
    });
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ network: "testnet", sacContractId: id, code: "EURC", issuer: asset.issuer, decimals: 7 });
  });

  it("takes the decimals from the contract, whatever they are", async () => {
    const id = strict.chain.sac({ code: "SIXD", issuer: issuer() }, 6);
    expect(await json(await registerAsset(strict, id))).toMatchObject({ sacContractId: id, decimals: 6 });
    const stored = await db.prisma.asset.findFirst({ where: { sacContractId: id } });
    expect(stored?.decimals).toBe(6);
  });

  it("registers the native asset as XLM with no issuer", async () => {
    const id = strict.chain.sac("native");
    const body = await json(await registerAsset(strict, id));
    expect(body).toMatchObject({ sacContractId: id, code: "XLM", issuer: null, decimals: 7 });
  });

  it("answers 200 with the same asset when it is registered again, and does not read the chain again", async () => {
    const id = strict.chain.sac();
    const first = await registerAsset(strict, id);
    const readsAfterFirst = strict.chain.reads.length;
    const second = await registerAsset(strict, id, "b");
    expect([first.status, second.status]).toEqual([201, 200]);
    expect((await json(second))["id"]).toBe((await json(first))["id"]);
    expect(strict.chain.reads).toHaveLength(readsAfterFirst);
  });

  it("writes one asset when many requests register it at once", async () => {
    const id = strict.chain.sac();
    const answers = await Promise.all(Array.from({ length: 8 }, () => registerAsset(strict, id)));
    expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
    expect(new Set(await Promise.all(answers.map(async (res) => (await json(res))["id"]))).size).toBe(1);
    expect(await db.prisma.asset.count({ where: { sacContractId: id } })).toBe(1);
  });

  it("refuses a SAC the node reports at an address that is not its asset's address on this network, and writes nothing", async () => {
    // What a node on another network (a mainnet RPC behind a testnet deployment) would answer: a real SAC, at the id it has there.
    const asset = { type: "credit", code: "USDC", issuer: issuer() } as const;
    const foreign = deriveSacContractId(asset, "mainnet");
    strict.chain.contracts.set(foreign, { kind: "stellar_asset", asset, decimals: 7 });
    const res = await registerAsset(strict, foreign);
    expect(res.status).toBe(422);
    expect(await json(res)).toMatchObject({ code: "asset_not_supported", detail: expect.stringContaining("testnet") as unknown });
    expect(await db.prisma.asset.count({ where: { sacContractId: foreign } })).toBe(0);
  });

  it("refuses a contract that is not a Stellar Asset Contract, and writes nothing", async () => {
    const wasm = strict.chain.vault();
    const res = await registerAsset(strict, wasm);
    expect(res.status).toBe(422);
    expect(await json(res)).toMatchObject({ code: "asset_not_supported" });
    expect(await db.prisma.asset.count({ where: { sacContractId: wasm } })).toBe(0);
  });

  it("refuses an address with no contract on the ledger", async () => {
    const res = await registerAsset(strict, newContractId());
    expect(res.status).toBe(422);
    expect(await json(res)).toMatchObject({ code: "asset_not_supported" });
  });

  it("refuses a SAC whose entry cannot be read", async () => {
    const id = strict.chain.sac();
    strict.chain.failure = new ContractInstanceError("unreadable_entry", "broken");
    const res = await registerAsset(strict, id);
    strict.chain.failure = undefined;
    expect(res.status).toBe(422);
    expect(await json(res)).toMatchObject({ code: "asset_not_supported" });
    expect(await db.prisma.asset.count({ where: { sacContractId: id } })).toBe(0);
  });

  it("answers 503 when the node cannot be reached, so the caller can retry, and writes nothing", async () => {
    const id = strict.chain.sac();
    strict.chain.failure = new RpcUnavailableError(4, "network", ["0:https://node.example"]);
    const res = await registerAsset(strict, id);
    strict.chain.failure = undefined;
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ code: "service_unavailable" });
    expect(await db.prisma.asset.count({ where: { sacContractId: id } })).toBe(0);
    expect((await registerAsset(strict, id)).status).toBe(201);
  });

  it("refuses another network than the one this deployment follows, without asking the chain", async () => {
    const id = strict.chain.sac();
    const reads = strict.chain.reads.length;
    const res = await call(strict, "/assets", { method: "POST", as: "a", body: { network: "mainnet", sacContractId: id } });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ code: "validation_failed" });
    expect(strict.chain.reads).toHaveLength(reads);
  });

  it.each([
    ["lowercase", () => newContractId().toLowerCase()],
    ["an account", () => issuer()],
    ["empty", () => ""],
    ["short", () => "C123"],
  ])("refuses a contract id that is %s", async (_name, make) => {
    const reads = strict.chain.reads.length;
    expect((await registerAsset(strict, make())).status).toBe(400);
    expect(strict.chain.reads).toHaveLength(reads);
  });

  it("refuses a body with no network", async () => {
    expect((await call(strict, "/assets", { method: "POST", as: "a", body: { sacContractId: strict.chain.sac() } })).status).toBe(400);
  });

  it("needs the admin scope: write and read keys get 403 and no key gets 401, none of them reads the chain", async () => {
    const id = strict.chain.sac();
    const reads = strict.chain.reads.length;
    expect((await registerAsset(strict, id, "aWrite")).status).toBe(403);
    expect((await registerAsset(strict, id, "aRead")).status).toBe(403);
    expect((await call(strict, "/assets", { method: "POST", body: { network: "testnet", sacContractId: id } })).status).toBe(401);
    expect(strict.chain.reads).toHaveLength(reads);
    expect(await db.prisma.asset.count({ where: { sacContractId: id } })).toBe(0);
  });

  it("replays the answer of a retry with the same Idempotency-Key without reading the chain again", async () => {
    const id = strict.chain.sac();
    const headers = { "idempotency-key": `asset-${id}` };
    const first = await call(strict, "/assets", { method: "POST", as: "a", body: { network: "testnet", sacContractId: id }, headers });
    const reads = strict.chain.reads.length;
    const retry = await call(strict, "/assets", { method: "POST", as: "a", body: { network: "testnet", sacContractId: id }, headers });
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await json(retry)).toEqual(await json(first));
    expect(strict.chain.reads).toHaveLength(reads);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("GET /v1/assets", { tags: ["integration"] }, () => {
  it("lists the registered assets of the network to any tenant, a page at a time", async () => {
    const ids = [strict.chain.sac(), strict.chain.sac(), strict.chain.sac()];
    for (const id of ids) expect((await registerAsset(strict, id)).status).toBe(201);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: Response = await call(strict, `/assets?limit=2${cursor === null ? "" : `&cursor=${cursor}`}`, { as: "b" });
      const page = (await json(res)) as { data: { sacContractId: string }[]; nextCursor: string | null };
      expect(page.data.length).toBeLessThanOrEqual(2);
      seen.push(...page.data.map((item) => item.sacContractId));
      cursor = page.nextCursor;
    } while (cursor !== null);
    for (const id of ids) expect(seen).toContain(id);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("does not list an asset of another network", async () => {
    const id = newContractId();
    await db.prisma.asset.create({ data: { network: "mainnet", sacContractId: id, code: "USDC", issuer: issuer(), decimals: 7 } });
    const page = (await json(await call(strict, "/assets?limit=100", { as: "a" }))) as unknown as { data: { sacContractId: string }[] };
    expect(page.data.map((item) => item.sacContractId)).not.toContain(id);
  });

  it("works with a read-only key and refuses no key", async () => {
    expect((await call(strict, "/assets", { as: "aRead" })).status).toBe(200);
    expect((await call(strict, "/assets")).status).toBe(401);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("POST /v1/vaults", { tags: ["integration"] }, () => {
  it("registers a vault whose code is on the allow-list as verified, with the hash and the ledger from the chain", async () => {
    const id = strict.chain.vault();
    const res = await registerVault(strict, id);
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({
      network: "testnet",
      contractId: id,
      wasmHash: TRUSTED_HASH,
      status: "verified",
      registeredFromLedger: String(LEDGER),
      assets: [],
    });
  });

  it("registers the vault deployed on the testnet, read from its real instance entry, when the hash of the build is on the allow-list", async () => {
    const { instance } = await readContractInstance({ getLedgerEntries: () => Promise.resolve(DEPLOYED_VAULT.response) }, DEPLOYED_VAULT.contractId);
    expect(instance).toEqual({ kind: "wasm", wasmHash: DEPLOYED_VAULT.wasmHash });
    strict.chain.contracts.set(DEPLOYED_VAULT.contractId, instance!);
    const res = await registerVault(strict, DEPLOYED_VAULT.contractId);
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ contractId: DEPLOYED_VAULT.contractId, wasmHash: DEPLOYED_VAULT.wasmHash, status: "verified" });
  });

  it("answers 200 with the same vault when the same tenant registers it again, and does not read the chain again", async () => {
    const id = strict.chain.vault();
    const first = await registerVault(strict, id);
    const reads = strict.chain.reads.length;
    const second = await registerVault(strict, id);
    expect([first.status, second.status]).toEqual([201, 200]);
    expect((await json(second))["id"]).toBe((await json(first))["id"]);
    expect(strict.chain.reads).toHaveLength(reads);
  });

  it("answers 409 to another tenant, without saying whose vault it is, and leaves the registration as it was", async () => {
    const id = strict.chain.vault();
    const mine = await json(await registerVault(strict, id, "a"));
    const res = await registerVault(strict, id, "b");
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body).toMatchObject({ code: "conflict" });
    expect(JSON.stringify(body)).not.toContain(strict.keys["a"]?.tenantId ?? "never");
    expect(JSON.stringify(body)).not.toContain(String(mine["id"]));
    expect((await db.prisma.vault.findMany({ where: { contractId: id } })).map((vault) => vault.tenantId)).toEqual([strict.keys["a"]?.tenantId]);
    expect((await json(await call(strict, "/vaults?limit=100", { as: "b" })))["data"]).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ contractId: id })]),
    );
  });

  it("gives a vault to exactly one of two tenants that register it at the same time", async () => {
    const id = strict.chain.vault();
    const answers = await Promise.all([
      registerVault(strict, id, "a"),
      registerVault(strict, id, "b"),
      registerVault(strict, id, "a"),
      registerVault(strict, id, "b"),
    ]);
    const statuses = answers.map((res) => res.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(1);
    expect(statuses.every((status) => [200, 201, 409].includes(status))).toBe(true);
    expect(await db.prisma.vault.count({ where: { contractId: id } })).toBe(1);
  });

  it("refuses a vault whose code is not on the allow-list, and writes nothing", async () => {
    const id = strict.chain.vault(UNTRUSTED_HASH);
    const res = await registerVault(strict, id);
    expect(res.status).toBe(422);
    expect(await json(res)).toMatchObject({ code: "vault_not_verified" });
    expect(await db.prisma.vault.count({ where: { contractId: id } })).toBe(0);
  });

  it("refuses a Stellar Asset Contract, which holds no Wasm code to verify", async () => {
    const res = await registerVault(strict, strict.chain.sac());
    expect(res.status).toBe(422);
    expect(await json(res)).toMatchObject({ code: "vault_not_verified" });
  });

  it("refuses an address with no contract on the ledger", async () => {
    const res = await registerVault(strict, newContractId());
    expect(res.status).toBe(422);
    expect(await json(res)).toMatchObject({ code: "vault_not_verified" });
  });

  it("answers 503 when the node cannot be reached, and 422 when the entry cannot be read, writing nothing", async () => {
    const id = strict.chain.vault();
    strict.chain.failure = new RpcUnavailableError(4, "network", ["0:https://node.example"]);
    const down = await registerVault(strict, id);
    strict.chain.failure = new ContractInstanceError("unreadable_entry", "broken");
    const broken = await registerVault(strict, id);
    strict.chain.failure = undefined;
    expect([down.status, broken.status]).toEqual([503, 422]);
    expect(await db.prisma.vault.count({ where: { contractId: id } })).toBe(0);
  });

  it("accepts a code that is not on the allow-list when ALLOW_UNVERIFIED_VAULTS is set, and says so in the log", async () => {
    const id = lenient.chain.vault(UNTRUSTED_HASH);
    const res = await registerVault(lenient, id);
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ wasmHash: UNTRUSTED_HASH, status: "verified" });
    expect(lenient.logs.join("")).toContain("ALLOW_UNVERIFIED_VAULTS");
    // The flag lifts only the allow-list: a contract that is not Wasm code is still refused.
    expect((await registerVault(lenient, lenient.chain.sac())).status).toBe(422);
  });

  it("does not say it was lenient for a vault that is on the allow-list", async () => {
    const before = lenient.logs.filter((line) => line.includes("ALLOW_UNVERIFIED_VAULTS")).length;
    expect((await registerVault(lenient, lenient.chain.vault(TRUSTED_HASH))).status).toBe(201);
    expect(lenient.logs.filter((line) => line.includes("ALLOW_UNVERIFIED_VAULTS"))).toHaveLength(before);
  });

  it("refuses another network, a bad contract id and a missing body field, without asking the chain", async () => {
    const reads = strict.chain.reads.length;
    expect((await call(strict, "/vaults", { method: "POST", as: "a", body: { network: "mainnet", contractId: strict.chain.vault() } })).status).toBe(400);
    expect((await registerVault(strict, "not-a-contract")).status).toBe(400);
    expect((await call(strict, "/vaults", { method: "POST", as: "a", body: { contractId: strict.chain.vault() } })).status).toBe(400);
    expect(strict.chain.reads).toHaveLength(reads);
  });

  it("needs the admin scope", async () => {
    const id = strict.chain.vault();
    expect((await registerVault(strict, id, "aWrite")).status).toBe(403);
    expect((await registerVault(strict, id, "aRead")).status).toBe(403);
    expect((await call(strict, "/vaults", { method: "POST", body: { network: "testnet", contractId: id } })).status).toBe(401);
    expect(await db.prisma.vault.count({ where: { contractId: id } })).toBe(0);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("reading vaults", { tags: ["integration"] }, () => {
  it("shows a tenant its own vaults only, and a vault of another tenant is 404", async () => {
    const mine = await json(await registerVault(strict, strict.chain.vault(), "a"));
    const theirs = await json(await registerVault(strict, strict.chain.vault(), "b"));
    const page = (await json(await call(strict, "/vaults?limit=100", { as: "a" }))) as unknown as { data: { id: string }[] };
    expect(page.data.map((vault) => vault.id)).toContain(mine["id"]);
    expect(page.data.map((vault) => vault.id)).not.toContain(theirs["id"]);
    expect((await call(strict, `/vaults/${String(mine["id"])}`, { as: "a" })).status).toBe(200);
    expect((await call(strict, `/vaults/${String(theirs["id"])}`, { as: "a" })).status).toBe(404);
    expect((await call(strict, `/vaults/${String(mine["id"])}`, { as: "aRead" })).status).toBe(200);
  });

  it("answers 404 for an id that does not exist, 400 for one that is not a UUID, 401 without a key", async () => {
    expect((await call(strict, "/vaults/00000000-0000-4000-8000-000000000000", { as: "a" })).status).toBe(404);
    expect((await call(strict, "/vaults/nope", { as: "a" })).status).toBe(400);
    expect((await call(strict, "/vaults")).status).toBe(401);
  });

  it("pages in creation order", async () => {
    const tenant = await createTenantKey(db.prisma, PEPPER, { name: "tenant-pages", scopes: ["read", "write", "admin"] });
    strict.keys["pages"] = tenant;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(String((await json(await registerVault(strict, strict.chain.vault(), "pages")))["id"]));
    const first = (await json(await call(strict, "/vaults?limit=2", { as: "pages" }))) as unknown as { data: { id: string }[]; nextCursor: string };
    const second = (await json(await call(strict, `/vaults?limit=2&cursor=${first.nextCursor}`, { as: "pages" }))) as unknown as {
      data: { id: string }[];
      nextCursor: null;
    };
    expect([...first.data, ...second.data].map((vault) => vault.id)).toEqual(ids);
    expect(second.nextCursor).toBeNull();
  });
});

describe.skipIf(!shouldRunDatabaseTests)("POST /v1/vaults/{id}/assets", { tags: ["integration"] }, () => {
  async function vaultAndAsset(as = "a") {
    const vault = await json(await registerVault(strict, strict.chain.vault(), as));
    const asset = await json(await registerAsset(strict, strict.chain.sac(), as));
    return { vaultId: String(vault["id"]), assetId: String(asset["id"]) };
  }

  it("lets a vault hold an asset: 201 the first time, 200 after, and the vault shows it", async () => {
    const { vaultId, assetId } = await vaultAndAsset();
    const first = await enable(strict, vaultId, assetId);
    const second = await enable(strict, vaultId, assetId);
    expect([first.status, second.status]).toEqual([201, 200]);
    expect(await json(first)).toEqual({ vaultId, assetId, enabled: true });
    expect(await json(await call(strict, `/vaults/${vaultId}`, { as: "a" }))).toMatchObject({ assets: [{ assetId, enabled: true }] });
    expect(await db.prisma.vaultAsset.count({ where: { vaultId } })).toBe(1);
  });

  it("switches an asset that was disabled back on", async () => {
    const { vaultId, assetId } = await vaultAndAsset();
    await enable(strict, vaultId, assetId);
    await db.prisma.vaultAsset.update({ where: { vaultId_assetId: { vaultId, assetId } }, data: { enabled: false } });
    const res = await enable(strict, vaultId, assetId);
    expect(res.status).toBe(200);
    expect((await db.prisma.vaultAsset.findUniqueOrThrow({ where: { vaultId_assetId: { vaultId, assetId } } })).enabled).toBe(true);
  });

  it("holds one row when many requests enable the same asset at once", async () => {
    const { vaultId, assetId } = await vaultAndAsset();
    const answers = await Promise.all(Array.from({ length: 6 }, () => enable(strict, vaultId, assetId)));
    expect(answers.every((res) => res.status === 200 || res.status === 201)).toBe(true);
    expect(await db.prisma.vaultAsset.count({ where: { vaultId } })).toBe(1);
  });

  it("is 404 for a vault of another tenant, and writes nothing for it", async () => {
    const { vaultId, assetId } = await vaultAndAsset("a");
    expect((await enable(strict, vaultId, assetId, "b")).status).toBe(404);
    expect(await db.prisma.vaultAsset.count({ where: { vaultId } })).toBe(0);
  });

  it("is 404 for an asset that is not registered, 400 for an id that is not a UUID", async () => {
    const { vaultId } = await vaultAndAsset();
    expect((await enable(strict, vaultId, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await enable(strict, vaultId, "nope")).status).toBe(400);
    expect((await call(strict, `/vaults/${vaultId}/assets`, { method: "POST", as: "a", body: {} })).status).toBe(400);
  });

  it("refuses an asset of another network than the vault", async () => {
    const { vaultId } = await vaultAndAsset();
    const other = await db.prisma.asset.create({ data: { network: "mainnet", sacContractId: newContractId(), code: "USDC", issuer: issuer(), decimals: 7 } });
    const res = await enable(strict, vaultId, other.id);
    expect(res.status).toBe(422);
    expect(await json(res)).toMatchObject({ code: "asset_not_supported" });
  });

  it("refuses a vault that is disabled", async () => {
    const { vaultId, assetId } = await vaultAndAsset();
    await db.prisma.vault.update({ where: { id: vaultId }, data: { status: "disabled" } });
    expect((await enable(strict, vaultId, assetId)).status).toBe(409);
    expect(await db.prisma.vaultAsset.count({ where: { vaultId } })).toBe(0);
  });

  it("needs the admin scope", async () => {
    const { vaultId, assetId } = await vaultAndAsset();
    expect((await enable(strict, vaultId, assetId, "aWrite")).status).toBe(403);
    expect((await enable(strict, vaultId, assetId, "aRead")).status).toBe(403);
    expect(await db.prisma.vaultAsset.count({ where: { vaultId } })).toBe(0);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("what the indexer follows", { tags: ["integration"] }, () => {
  const followed = () => new PrismaAssetRegistry(db.prisma as never, testConfig({})).listSacContractIds();

  it("follows an asset once a verified vault holds it, and not before", async () => {
    const sacId = strict.chain.sac();
    const asset = await json(await registerAsset(strict, sacId));
    const vault = await json(await registerVault(strict, strict.chain.vault()));
    expect(await followed()).not.toContain(sacId);
    expect((await enable(strict, String(vault["id"]), String(asset["id"]))).status).toBe(201);
    expect(await followed()).toContain(sacId);
  });

  it("does not follow what only a disabled vault holds", async () => {
    const sacId = strict.chain.sac();
    const asset = await json(await registerAsset(strict, sacId));
    const vault = await json(await registerVault(strict, strict.chain.vault()));
    await enable(strict, String(vault["id"]), String(asset["id"]));
    await db.prisma.vault.update({ where: { id: String(vault["id"]) }, data: { status: "disabled" } });
    expect(await followed()).not.toContain(sacId);
  });
});
