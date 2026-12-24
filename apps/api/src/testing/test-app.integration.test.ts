import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_CONFIG } from "../common/tokens.js";
import type { AppConfig } from "../common/config.js";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { createTestApp, type TestApp } from "./test-app.js";

describe.skipIf(!shouldRunDatabaseTests)("createTestApp", { tags: ["integration"] }, () => {
  let db: TestDatabase;
  let plain: TestApp;
  let configured: TestApp;
  const HASH = "ab".repeat(32);

  beforeAll(async () => {
    db = await createTestDatabase();
    plain = await createTestApp(db.url, db.prisma);
    configured = await createTestApp(db.url, db.prisma, { config: { MUXPAY_VAULT_WASM_HASHES: [HASH], INDEXER_START_LEDGER: 123 } });
  });

  afterAll(async () => {
    await plain?.close();
    await configured?.close();
    await db?.drop();
  });

  it("runs the application with the configuration it is given on top of the test one", () => {
    expect(configured.app.get<AppConfig>(APP_CONFIG).MUXPAY_VAULT_WASM_HASHES).toEqual([HASH]);
    expect(configured.app.get<AppConfig>(APP_CONFIG).INDEXER_START_LEDGER).toBe(123);
    expect(configured.app.get<AppConfig>(APP_CONFIG).DATABASE_URL).toBe(db.url);
  });

  it("leaves the test configuration as it was when none is given", () => {
    expect(plain.app.get<AppConfig>(APP_CONFIG).MUXPAY_VAULT_WASM_HASHES).toEqual([]);
    expect(plain.app.get<AppConfig>(APP_CONFIG).INDEXER_START_LEDGER).toBeUndefined();
  });
});
