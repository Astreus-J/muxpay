import { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Asset, encodeMuxedContractAddress, rpc } from "@stellar/stellar-sdk";
import { RpcClient, decodeWAddress } from "@muxpay/stellar";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testConfig } from "../common/test-config.js";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { IndexerLoop, type IndexerLogger } from "../indexer/indexer-loop.js";
import { PaymentMatcher } from "../indexer/payment-matcher.js";
import { PostgresPageSink } from "../indexer/postgres-page-sink.js";
import { PrismaAssetRegistry } from "../indexer/prisma-asset-registry.js";
import type { PrismaService } from "../database/prisma.service.js";
import { createTestApp, type TestApp } from "../testing/test-app.js";
import { sendSacTransfer } from "../testing/sac-transfer.js";
import { evidenceFile, formatEvidence } from "./evidence.js";
import { loadTestnetConfig, type TestnetConfig } from "./testnet-config.js";

/**
 * The CAP-84 flow with nothing simulated except the database being a throwaway one (QA-03): a real transfer to a `W...`
 * address on Stellar testnet, read back by the real indexer from the public RPC, matched to the customer who owns the
 * address, and shown by the real API. It sends a transaction, so it runs only with `npm run test:testnet` (the manual
 * `testnet` workflow), and it needs DATABASE_URL, a funded payer and the demo asset and vault (see testnet-config.ts).
 *
 * Every run uses a fresh database, a fresh customer, and an amount of its own, and the indexer starts at the ledger the
 * node is at when the run begins, so what earlier runs left on the chain cannot be mistaken for this run's payment.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

function keystoreSecret(identity: string): string | undefined {
  try {
    return execFileSync("stellar", ["keys", "secret", identity], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Json {
  [key: string]: unknown;
}

describe("the CAP-84 flow on Stellar testnet", { tags: ["testnet"] }, () => {
  let config: TestnetConfig;
  let db: TestDatabase;
  let app: TestApp;
  let key: string;
  let loop: IndexerLoop | undefined;
  let running: Promise<void> | undefined;
  const logs: string[] = [];

  beforeAll(async () => {
    if (!shouldRunDatabaseTests) throw new Error("The testnet test needs DATABASE_URL: a Postgres server it may create a database on.");
    config = loadTestnetConfig({
      env: process.env,
      readFile: (name) => (existsSync(join(ROOT, name)) ? readFileSync(join(ROOT, name), "utf8") : undefined),
      keystoreSecret,
    });
    db = await createTestDatabase();
    app = await createTestApp(db.url, db.prisma, {
      config: { MUXPAY_VAULT_WASM_HASHES: [config.vaultWasmHash], STELLAR_NETWORK: "testnet", STELLAR_RPC_URLS: [config.rpcUrl] },
    });
    key = (await app.tenantKey("qa-03", ["read", "write", "admin"])).key;
  }, 120_000);

  afterAll(async () => {
    await loop?.stop();
    await running;
    await app?.close();
    await db?.drop();
  }, 60_000);

  async function api(path: string, options: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: Json }> {
    const response = await app.call(`/v1${path}`, { key, ...options });
    return { status: response.status, body: (await response.json()) as Json };
  }

  it("attributes a transfer to a W address to the customer who owns it", { timeout: 300_000 }, async () => {
    // 1. The tenant's side: the asset, the vault, a customer and one destination, through the API.
    const asset = await api("/assets", { method: "POST", body: { network: "testnet", sacContractId: config.assetSacId } });
    expect(asset.status, JSON.stringify(asset.body)).toBe(201);
    const vault = await api("/vaults", { method: "POST", body: { network: "testnet", contractId: config.vaultContractId } });
    expect(vault.status, JSON.stringify(vault.body)).toBe(201);
    expect((await api(`/vaults/${String(vault.body.id)}/assets`, { method: "POST", body: { assetId: asset.body.id } })).status).toBeLessThan(300);
    const externalId = `qa03-${randomUUID()}`;
    const customer = await api("/customers", { method: "POST", body: { externalId, name: "QA-03" } });
    expect(customer.status).toBe(201);
    const destination = await api("/destinations", { method: "POST", body: { customerId: customer.body.id, vaultId: vault.body.id, label: "qa-03" } });
    expect(destination.status, JSON.stringify(destination.body)).toBe(201);
    const wAddress = String(destination.body.wAddress);
    const decoded = decodeWAddress(wAddress);
    expect(decoded.contractId).toBe(config.vaultContractId);
    expect(decoded.id.toString()).toBe(String(destination.body.muxId));
    expect(wAddress).toBe(encodeMuxedContractAddress(config.vaultContractId, decoded.id.toString()));

    // 2. The indexer starts at the ledger the node is at now, before anything is sent.
    const node = new rpc.Server(config.rpcUrl);
    const source = new RpcClient({ endpoints: [config.rpcUrl] });
    const tip = (await node.getLatestLedger()).sequence;
    const logger: IndexerLogger = {
      debug: () => undefined,
      info: (fields, message) => void logs.push(`${message} ${JSON.stringify(fields)}`),
      warn: (fields, message) => void logs.push(`WARN ${message} ${JSON.stringify(fields)}`),
      error: (fields, message) => void logs.push(`ERROR ${message} ${JSON.stringify(fields)}`),
    };
    const sink = new PostgresPageSink({
      prisma: db.prisma,
      databaseUrl: db.url,
      network: "testnet",
      handler: new PaymentMatcher({ network: "testnet", logger }),
      logger,
    });
    loop = new IndexerLoop(
      source,
      new PrismaAssetRegistry(db.prisma as unknown as PrismaService, testConfig({ STELLAR_NETWORK: "testnet" })),
      sink,
      { pageLimit: 100, pollIntervalMs: 2000, startLedger: tip },
      logger,
    );
    running = loop.run();

    // 3. A payer sends an amount no other run has: 1 MUXUSD and a random number of stroops.
    const amount = 10_000_000n + BigInt(randomInt(1, 9_999_999));
    const sent = await sendSacTransfer({
      node,
      secret: config.payerSecret,
      asset: new Asset(config.assetCode, config.assetIssuer),
      destination: wAddress,
      amount,
      sleep,
    });
    expect(sent.ledger).toBeGreaterThan(tip);

    // 4. The indexer reads it from the node, and the API shows the payment.
    const deadline = Date.now() + 150_000;
    let payment: Json | undefined;
    while (payment === undefined && Date.now() < deadline) {
      const list = await api(`/payments?customerId=${String(customer.body.id)}`);
      expect(list.status).toBe(200);
      payment = (list.body.data as Json[]).find((candidate) => candidate.txHash === sent.txHash);
      if (payment === undefined) await sleep(2000);
    }
    if (payment === undefined) {
      throw new Error(`The API has no payment for ${sent.txHash} after 150 s. Indexer log:\n${logs.slice(-15).join("\n")}`);
    }

    expect(payment).toMatchObject({
      status: "confirmed",
      customerId: customer.body.id,
      destinationId: destination.body.id,
      vaultId: vault.body.id,
      assetId: asset.body.id,
      amount: amount.toString(),
      from: sent.from,
      txHash: sent.txHash,
      ledger: sent.ledger,
    });

    // The evidence a run leaves: public values only. Vitest may not show console output, so it is also appended to a file.
    const line = formatEvidence({
      paymentId: String(payment.id),
      customerId: String(customer.body.id),
      wAddress,
      amount,
      txHash: sent.txHash,
      ledger: sent.ledger,
      from: sent.from,
    });
    const file = evidenceFile(process.env);
    if (file !== undefined) appendFileSync(file, `${line}\n`);
    // eslint-disable-next-line no-console -- the evidence of the run is its output
    console.info(line);

    // 5. What the customer is owed, and what the vault holds, both from the subledger.
    const balances = await api(`/customers/${String(customer.body.id)}/balances`);
    expect(balances.body.balances).toEqual([{ assetId: asset.body.id, amount: amount.toString() }]);
    const held = await api(`/vaults/${String(vault.body.id)}/balances`);
    expect(held.body.assets).toEqual([
      expect.objectContaining({ assetId: asset.body.id, total: amount.toString(), attributed: amount.toString(), unattributed: "0" }),
    ]);
  });
});
