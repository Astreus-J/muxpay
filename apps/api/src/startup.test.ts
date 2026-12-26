import "reflect-metadata";
import { Test } from "@nestjs/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "./app.module.js";
import { TEST_ENV } from "./common/test-config.js";

describe("application start", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fails on an invalid configuration, naming the variable and not the secrets", async () => {
    for (const [name, value] of Object.entries(TEST_ENV)) vi.stubEnv(name, value);
    vi.stubEnv("DATABASE_URL", "postgresql://muxpay:S3CRET-PASSWORD@db:5432/muxpay");
    vi.stubEnv("APP_ENCRYPTION_KEY", "not-base64");

    const start = Test.createTestingModule({ imports: [AppModule] }).compile();

    await expect(start).rejects.toThrow(/Invalid or missing environment variables: APP_ENCRYPTION_KEY$/);
    await expect(start).rejects.not.toThrow(/S3CRET-PASSWORD/);
  });
});
