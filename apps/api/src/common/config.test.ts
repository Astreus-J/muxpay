import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("applies defaults and coerces PORT", () => {
    const config = loadConfig({ DATABASE_URL: "postgresql://u:p@h/db", REDIS_URL: "redis://h:6379", API_KEY_PEPPER: "x".repeat(32), PORT: "8080" });
    expect(config).toMatchObject({ NODE_ENV: "development", PORT: 8080, LOG_LEVEL: "info" });
  });

  it("names the broken variables and never prints their values", () => {
    const attempt = () => loadConfig({ DATABASE_URL: "", REDIS_URL: "redis://h", PORT: "not-a-port", LOG_LEVEL: "loud-secret-value" });
    expect(attempt).toThrow(/DATABASE_URL/);
    expect(attempt).toThrow(/PORT/);
    expect(attempt).toThrow(/LOG_LEVEL/);
    expect(attempt).not.toThrow(/loud-secret-value|not-a-port/);
  });

  it("requires a pepper of at least 32 characters and refuses the placeholder in production", () => {
    const base = { DATABASE_URL: "postgresql://u:p@h/db", REDIS_URL: "redis://h:6379" };
    expect(() => loadConfig({ ...base })).toThrow(/API_KEY_PEPPER/);
    expect(() => loadConfig({ ...base, API_KEY_PEPPER: "short" })).toThrow(/API_KEY_PEPPER/);
    const placeholder = "change-me-change-me-change-me-change-me";
    expect(loadConfig({ ...base, API_KEY_PEPPER: placeholder }).API_KEY_PEPPER).toBe(placeholder);
    expect(() => loadConfig({ ...base, API_KEY_PEPPER: placeholder, NODE_ENV: "production" })).toThrow(/API_KEY_PEPPER/);
    expect(() => loadConfig({ ...base, API_KEY_PEPPER: placeholder, NODE_ENV: "production" })).not.toThrow(/change-me/);
  });

  it("does not leak a password from a malformed URL variable", () => {
    expect(() => loadConfig({ REDIS_URL: "redis://:hunter2@h", API_KEY_PEPPER: "x".repeat(32) })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ REDIS_URL: "redis://:hunter2@h" })).not.toThrow(/hunter2/);
  });
});
