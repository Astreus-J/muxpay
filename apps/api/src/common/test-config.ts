import { loadConfig, type AppConfig } from "./config.js";

/** A valid environment made of placeholders, for tests that need an AppConfig. */
export const TEST_ENV: Readonly<Record<string, string>> = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://unused",
  REDIS_URL: "redis://unused",
  API_KEY_PEPPER: "x".repeat(32),
  APP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
};

/** The configuration `loadConfig` builds from TEST_ENV, with fields replaced by the test. */
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return { ...loadConfig(TEST_ENV), ...overrides };
}
