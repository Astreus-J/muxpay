import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { NETWORK_PASSPHRASES, TESTNET_RPC_URL, loadConfig } from "./config.js";
import { TEST_ENV } from "./test-config.js";

const ENV_EXAMPLE = new URL("../../../../.env.example", import.meta.url);
const PLACEHOLDER_KEY = Buffer.from("change-me-change-me-change-me-12").toString("base64");
const HASH = "a".repeat(64);

/** Returns a thunk, so a test can either call it for the config or pass it to `expect(...).toThrow`. */
const load = (overrides: Record<string, string | undefined>) => () => loadConfig({ ...TEST_ENV, ...overrides });

describe("rate limit settings", () => {
  it.each(["RATE_LIMIT_KEY_PER_MINUTE", "RATE_LIMIT_IP_PER_MINUTE", "RATE_LIMIT_STRICT_PER_MINUTE"])("%s must be a whole number from 1 to 1000000", (name) => {
    expect(load({ [name]: "1" })).not.toThrow();
    expect(load({ [name]: "1000000" })).not.toThrow();
    for (const bad of ["0", "-5", "1000001", "1.5", "many"]) expect(load({ [name]: bad }), `${name}=${bad}`).toThrow(name);
  });
});

describe("webhook delivery settings", () => {
  it("bound the concurrency to 1-200 and the reconcile interval to 250 ms-5 min", () => {
    expect(load({ WEBHOOK_DELIVERY_CONCURRENCY: "1" })).not.toThrow();
    expect(load({ WEBHOOK_DELIVERY_CONCURRENCY: "200" })).not.toThrow();
    for (const bad of ["0", "201", "-1", "2.5", "lots"]) expect(load({ WEBHOOK_DELIVERY_CONCURRENCY: bad }), bad).toThrow("WEBHOOK_DELIVERY_CONCURRENCY");
    expect(load({ WEBHOOK_RECONCILE_INTERVAL_MS: "250" })).not.toThrow();
    expect(load({ WEBHOOK_RECONCILE_INTERVAL_MS: "300000" })).not.toThrow();
    expect(load({ WEBHOOK_RECONCILE_INTERVAL_MS: "300001" }), "300001").toThrow("WEBHOOK_RECONCILE_INTERVAL_MS");
    for (const bad of ["249", "0", "1.5", "soon"]) expect(load({ WEBHOOK_RECONCILE_INTERVAL_MS: bad }), bad).toThrow("WEBHOOK_RECONCILE_INTERVAL_MS");
  });

  it("bounds the secret rotation overlap to 0-30 days, defaulting to 24 hours", () => {
    expect(load({})().WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS).toBe(86_400);
    expect(load({ WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS: "0" })().WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS).toBe(0);
    expect(load({ WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS: "2592000" })().WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS).toBe(2_592_000);
    for (const bad of ["-1", "2592001", "1.5", "forever"]) {
      expect(load({ WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS: bad }), bad).toThrow("WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS");
    }
  });
});

describe("reconciliation settings", () => {
  it("tolerates 5 ledgers of indexer lag by default, and accepts 0 to 1000", () => {
    expect(load({})().RECONCILIATION_TOLERANCE_LEDGERS).toBe(5);
    expect(load({ RECONCILIATION_TOLERANCE_LEDGERS: "0" })().RECONCILIATION_TOLERANCE_LEDGERS).toBe(0);
    expect(load({ RECONCILIATION_TOLERANCE_LEDGERS: "1000" })).not.toThrow();
    for (const bad of ["-1", "1001", "2.5", "some"]) expect(load({ RECONCILIATION_TOLERANCE_LEDGERS: bad }), bad).toThrow("RECONCILIATION_TOLERANCE_LEDGERS");
  });
});

describe("indexer lag and metrics settings", () => {
  it("default to the thresholds of monitoring.md and no metrics listener", () => {
    expect(load({})()).toMatchObject({ INDEXER_LAG_DEGRADED_LEDGERS: 20, INDEXER_STALE_AFTER_SECONDS: 120, METRICS_HOST: "127.0.0.1" });
    expect(load({})().METRICS_PORT).toBeUndefined();
  });

  it("bound the thresholds and the port", () => {
    expect(load({ INDEXER_LAG_DEGRADED_LEDGERS: "0" })().INDEXER_LAG_DEGRADED_LEDGERS).toBe(0);
    for (const bad of ["-1", "1.5", "1000001", "lots"]) expect(load({ INDEXER_LAG_DEGRADED_LEDGERS: bad }), bad).toThrow("INDEXER_LAG_DEGRADED_LEDGERS");
    expect(load({ INDEXER_STALE_AFTER_SECONDS: "1" })).not.toThrow();
    for (const bad of ["0", "86401", "soon"]) expect(load({ INDEXER_STALE_AFTER_SECONDS: bad }), bad).toThrow("INDEXER_STALE_AFTER_SECONDS");
    expect(load({ METRICS_PORT: "9464" })().METRICS_PORT).toBe(9464);
    for (const bad of ["0", "65536", "http"]) expect(load({ METRICS_PORT: bad }), bad).toThrow("METRICS_PORT");
  });

  it("refuse a metrics port that is the public one", () => {
    expect(load({ PORT: "3000", METRICS_PORT: "3000" })).toThrow(/METRICS_PORT/);
    expect(load({ PORT: "3000", METRICS_PORT: "3001" })).not.toThrow();
  });
});

describe("loadConfig", () => {
  it("applies defaults and coerces numbers", () => {
    const config = loadConfig({ ...TEST_ENV, NODE_ENV: undefined, PORT: "8080" });
    expect(config).toMatchObject({
      NODE_ENV: "development",
      PORT: 8080,
      LOG_LEVEL: "info",
      STELLAR_NETWORK: "testnet",
      STELLAR_RPC_URLS: [TESTNET_RPC_URL],
      STELLAR_NETWORK_PASSPHRASE: NETWORK_PASSPHRASES.testnet,
      INDEXER_POLL_INTERVAL_MS: 2000,
      INDEXER_PAGE_LIMIT: 1000,
      MUXPAY_VAULT_WASM_HASHES: [],
      ALLOW_UNVERIFIED_VAULTS: false,
      WEBHOOK_ALLOW_PRIVATE_TARGETS: false,
      WEBHOOK_DELIVERY_CONCURRENCY: 10,
      WEBHOOK_RECONCILE_INTERVAL_MS: 5000,
      WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS: 86_400,
    });
    expect(config.INDEXER_START_LEDGER).toBeUndefined();
  });

  it("treats an empty variable as unset", () => {
    expect(load({ INDEXER_START_LEDGER: "", STELLAR_RPC_URLS: "", MUXPAY_VAULT_WASM_HASHES: "" })()).toMatchObject({
      STELLAR_RPC_URLS: [TESTNET_RPC_URL],
      MUXPAY_VAULT_WASM_HASHES: [],
    });
    expect(load({ DATABASE_URL: "" })).toThrow(/DATABASE_URL/);
  });

  it("names the broken variables and never prints their values", () => {
    const attempt = load({ DATABASE_URL: "", PORT: "not-a-port", LOG_LEVEL: "loud-secret-value", STELLAR_RPC_URLS: "ftp://h1dden" });
    expect(attempt).toThrow(/DATABASE_URL/);
    expect(attempt).toThrow(/PORT/);
    expect(attempt).toThrow(/LOG_LEVEL/);
    expect(attempt).toThrow(/STELLAR_RPC_URLS/);
    expect(attempt).not.toThrow(/loud-secret-value|not-a-port|h1dden/);
  });

  it("does not leak a password from a malformed URL variable", () => {
    expect(load({ DATABASE_URL: undefined, REDIS_URL: "redis://:hunter2@h" })).toThrow(/DATABASE_URL/);
    expect(load({ DATABASE_URL: undefined, REDIS_URL: "redis://:hunter2@h" })).not.toThrow(/hunter2/);
  });

  it("reads comma-separated lists, trimmed", () => {
    const config = loadConfig({
      ...TEST_ENV,
      STELLAR_RPC_URLS: "https://a.example , https://b.example",
      MUXPAY_VAULT_WASM_HASHES: `${HASH}, ${"b".repeat(64)}`,
    });
    expect(config.STELLAR_RPC_URLS).toEqual(["https://a.example", "https://b.example"]);
    expect(config.MUXPAY_VAULT_WASM_HASHES).toEqual([HASH, "b".repeat(64)]);
    expect(load({ MUXPAY_VAULT_WASM_HASHES: "not-a-hash" })).toThrow(/MUXPAY_VAULT_WASM_HASHES/);
  });

  it("ignores empty items in a list, but refuses a list with none", () => {
    expect(load({ STELLAR_RPC_URLS: "https://a.example," })().STELLAR_RPC_URLS).toEqual(["https://a.example"]);
    expect(load({ STELLAR_RPC_URLS: ",https://a.example,, " })().STELLAR_RPC_URLS).toEqual(["https://a.example"]);
    expect(load({ MUXPAY_VAULT_WASM_HASHES: `${HASH},` })().MUXPAY_VAULT_WASM_HASHES).toEqual([HASH]);
    expect(load({ STELLAR_RPC_URLS: ",," })).toThrow(/STELLAR_RPC_URLS/);
  });

  it("keeps indexer numbers inside what the RPC accepts", () => {
    expect(load({ INDEXER_START_LEDGER: "6314334" })().INDEXER_START_LEDGER).toBe(6314334);
    expect(load({ INDEXER_START_LEDGER: "0" })).toThrow(/INDEXER_START_LEDGER/);
    expect(load({ INDEXER_PAGE_LIMIT: "10000" })().INDEXER_PAGE_LIMIT).toBe(10000);
    expect(load({ INDEXER_PAGE_LIMIT: "10001" })).toThrow(/INDEXER_PAGE_LIMIT/);
    expect(load({ INDEXER_POLL_INTERVAL_MS: "10" })).toThrow(/INDEXER_POLL_INTERVAL_MS/);
  });

  it("accepts only true or false for flags", () => {
    expect(load({ ALLOW_UNVERIFIED_VAULTS: "true" })().ALLOW_UNVERIFIED_VAULTS).toBe(true);
    expect(load({ WEBHOOK_ALLOW_PRIVATE_TARGETS: "ture" })).toThrow(/WEBHOOK_ALLOW_PRIVATE_TARGETS/);
  });

  it("derives the passphrase from the network and refuses one that does not match", () => {
    const mainnet = load({ STELLAR_NETWORK: "mainnet", STELLAR_RPC_URLS: "https://rpc.example" })();
    expect(mainnet.STELLAR_NETWORK_PASSPHRASE).toBe(NETWORK_PASSPHRASES.mainnet);
    expect(load({ STELLAR_NETWORK_PASSPHRASE: NETWORK_PASSPHRASES.testnet })().STELLAR_NETWORK_PASSPHRASE).toBe(NETWORK_PASSPHRASES.testnet);
    expect(load({ STELLAR_NETWORK_PASSPHRASE: NETWORK_PASSPHRASES.mainnet })).toThrow(/STELLAR_NETWORK_PASSPHRASE/);
  });

  it("uses the passphrases of the two networks and the public testnet RPC, spelled out so a swap is seen", () => {
    expect(NETWORK_PASSPHRASES).toEqual({ testnet: "Test SDF Network ; September 2015", mainnet: "Public Global Stellar Network ; September 2015" });
    expect(TESTNET_RPC_URL).toBe("https://soroban-testnet.stellar.org");
  });

  it("requires RPC URLs on mainnet, where there is no public default", () => {
    expect(load({ STELLAR_NETWORK: "mainnet" })).toThrow(/STELLAR_RPC_URLS/);
  });

  it("requires secrets of the right shape", () => {
    expect(load({ API_KEY_PEPPER: undefined })).toThrow(/API_KEY_PEPPER/);
    expect(load({ API_KEY_PEPPER: "short" })).toThrow(/API_KEY_PEPPER/);
    expect(load({ APP_ENCRYPTION_KEY: undefined })).toThrow(/APP_ENCRYPTION_KEY/);
    expect(load({ APP_ENCRYPTION_KEY: Buffer.alloc(16).toString("base64") })).toThrow(/APP_ENCRYPTION_KEY/);
  });

  it("accepts an encryption key of exactly 32 bytes in standard base64", () => {
    const key = Buffer.alloc(32, 7).toString("base64");
    expect(load({ APP_ENCRYPTION_KEY: key })().APP_ENCRYPTION_KEY).toBe(key);
  });

  it.each([31, 33, 64])("refuses an encryption key of %i bytes", (bytes) => {
    expect(load({ APP_ENCRYPTION_KEY: Buffer.alloc(bytes, 7).toString("base64") })).toThrow(/APP_ENCRYPTION_KEY/);
  });

  it("refuses a 32-byte key in base64url or without padding", () => {
    // These bytes produce "-" and "_" in base64url.
    const bytes = Buffer.from(Array.from({ length: 32 }, (_, i) => 251 - i));
    const url = bytes.toString("base64url");
    expect(url).toMatch(/[-_]/);
    expect(load({ APP_ENCRYPTION_KEY: url })).toThrow(/APP_ENCRYPTION_KEY/);
    expect(load({ APP_ENCRYPTION_KEY: bytes.toString("base64").replace(/=$/, "") })).toThrow(/APP_ENCRYPTION_KEY/);
  });

  it("refuses placeholders and development-only switches in production, without printing them", () => {
    const production = { NODE_ENV: "production" };
    const placeholderPepper = "change-me-change-me-change-me-change-me";
    expect(load({ ...production })().NODE_ENV).toBe("production");
    expect(load({ API_KEY_PEPPER: placeholderPepper })().API_KEY_PEPPER).toBe(placeholderPepper);
    expect(load({ ...production, API_KEY_PEPPER: placeholderPepper })).toThrow(/API_KEY_PEPPER/);
    expect(load({ ...production, API_KEY_PEPPER: placeholderPepper })).not.toThrow(/change-me/);
    expect(load({ ...production, APP_ENCRYPTION_KEY: PLACEHOLDER_KEY })).toThrow(/APP_ENCRYPTION_KEY/);
    expect(load({ ...production, ALLOW_UNVERIFIED_VAULTS: "true" })).toThrow(/ALLOW_UNVERIFIED_VAULTS/);
    expect(load({ ...production, WEBHOOK_ALLOW_PRIVATE_TARGETS: "true" })).toThrow(/WEBHOOK_ALLOW_PRIVATE_TARGETS/);
  });

  it("reports a missing secret in production as missing, before the production rules run", () => {
    expect(load({ NODE_ENV: "production", API_KEY_PEPPER: undefined })).toThrow(/variables: API_KEY_PEPPER$/);
    expect(load({ NODE_ENV: "production", APP_ENCRYPTION_KEY: undefined })).toThrow(/variables: APP_ENCRYPTION_KEY$/);
  });
});

describe(".env.example", () => {
  const example = parseEnv(readFileSync(ENV_EXAMPLE, "utf8"));

  it("is a complete, valid configuration for development", () => {
    expect(() => loadConfig(example)).not.toThrow();
  });

  it("sets no empty STELLAR_ variable, which the Stellar CLI would read from this file as set (RL-03)", () => {
    const empty = Object.entries(example).filter(([name, value]) => name.startsWith("STELLAR_") && value === "");
    expect(empty).toEqual([]);
  });

  it("holds only placeholders: production refuses its secrets", () => {
    expect(() => loadConfig({ ...example, NODE_ENV: "production" })).toThrow(/API_KEY_PEPPER, APP_ENCRYPTION_KEY/);
  });
});
