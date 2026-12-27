import { describe, expect, it } from "vitest";
import { IDEMPOTENCY_TTL_MS, IN_PROGRESS_TIMEOUT_MS } from "./idempotency.service.js";

// B-08 asks for 24 hours of retention, and the API docs promise 60 seconds before a dead request is taken over.
describe("Idempotency-Key timings", () => {
  it("keeps a response for 24 hours", () => {
    expect(IDEMPOTENCY_TTL_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("takes over a request that has not finished after 60 seconds", () => {
    expect(IN_PROGRESS_TIMEOUT_MS).toBe(60 * 1000);
  });
});
