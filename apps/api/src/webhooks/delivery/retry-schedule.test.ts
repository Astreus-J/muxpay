import { describe, expect, it } from "vitest";
import { decideOutcome } from "./delivery-outcome.js";
import { JITTER_RATIO, MAX_ATTEMPTS, RETRY_DELAYS_MS, retryDelayMs } from "./retry-schedule.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

describe("the retry schedule (ADR-0012)", () => {
  it("waits 10 s, 1 min, 5 min, 30 min, 2 h, 6 h, 12 h and 24 h", () => {
    expect(RETRY_DELAYS_MS).toEqual([10 * SECOND, MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR, 12 * HOUR, 24 * HOUR]);
  });

  it("gives a delivery nine attempts: the first and one per wait", () => {
    expect(MAX_ATTEMPTS).toBe(9);
  });

  it("spreads each wait by 20% either way, and no more", () => {
    expect(JITTER_RATIO).toBe(0.2);
    RETRY_DELAYS_MS.forEach((base, index) => {
      const attempts = index + 1;
      expect(retryDelayMs(attempts, () => 0)).toBe(Math.round(base * 0.8));
      expect(retryDelayMs(attempts, () => 0.5)).toBe(base);
      expect(retryDelayMs(attempts, () => 0.999_999_999)).toBeLessThanOrEqual(Math.round(base * 1.2));
      expect(retryDelayMs(attempts, () => 0.999_999_999)).toBeGreaterThan(base * 1.19);
    });
  });

  it("moves linearly with the draw", () => {
    expect(retryDelayMs(1, () => 0.25)).toBe(9 * SECOND);
    expect(retryDelayMs(1, () => 0.75)).toBe(11 * SECOND);
  });

  it("stays inside the band over many random draws", () => {
    for (let attempt = 1; attempt <= 8; attempt++) {
      const base = RETRY_DELAYS_MS[attempt - 1] as number;
      for (let n = 0; n < 500; n++) {
        const delay = retryDelayMs(attempt) as number;
        expect(Number.isInteger(delay)).toBe(true);
        expect(delay).toBeGreaterThanOrEqual(Math.round(base * 0.8));
        expect(delay).toBeLessThanOrEqual(Math.round(base * 1.2));
      }
    }
  });

  it("returns null after the last attempt", () => {
    expect(retryDelayMs(9)).toBeNull();
    expect(retryDelayMs(10)).toBeNull();
    expect(retryDelayMs(8)).not.toBeNull();
  });

  it("refuses an attempt number that is not a positive integer, and a draw outside [0, 1)", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => retryDelayMs(bad)).toThrow(RangeError);
    for (const bad of [1, -0.1, Number.NaN]) expect(() => retryDelayMs(1, () => bad)).toThrow(RangeError);
  });
});

describe("what an answer means", () => {
  const answer = (status: number) => ({ kind: "response" as const, status, durationMs: 5 });
  const noAnswer = { kind: "failure" as const, reason: "timeout" as const, message: "no answer within 10 s", durationMs: 10_000 };

  it("delivers on any 2xx", () => {
    for (const status of [200, 201, 202, 204, 299]) expect(decideOutcome(answer(status), 1)).toEqual({ kind: "delivered" });
  });

  it("does not count 1xx, 3xx, 4xx or 5xx as delivered", () => {
    for (const status of [100, 199, 300, 301, 302, 307, 308, 400, 401, 404, 429, 500, 502, 503]) {
      expect(decideOutcome(answer(status), 1, () => 0.5).kind).toBe("retry");
    }
  });

  it("says that a redirect is not followed", () => {
    expect(decideOutcome(answer(302), 1, () => 0.5)).toEqual({ kind: "retry", delayMs: 10 * SECOND, error: "HTTP 302: redirects are not followed" });
  });

  it("treats 410 as gone, at every attempt, and does not retry it", () => {
    for (const attempt of [1, 5, 9]) expect(decideOutcome(answer(410), attempt)).toMatchObject({ kind: "gone" });
  });

  it("retries 404, which is not 410", () => {
    expect(decideOutcome(answer(404), 1, () => 0.5)).toMatchObject({ kind: "retry", error: "HTTP 404" });
  });

  it("retries when there was no answer, with the reason", () => {
    expect(decideOutcome(noAnswer, 2, () => 0.5)).toEqual({ kind: "retry", delayMs: MINUTE, error: "no answer within 10 s" });
  });

  it("fails after the ninth attempt, whatever the answer", () => {
    expect(decideOutcome(answer(500), 9)).toEqual({ kind: "failed", error: "HTTP 500" });
    expect(decideOutcome(noAnswer, 9)).toEqual({ kind: "failed", error: "no answer within 10 s" });
  });

  it("still delivers on the ninth attempt if it is answered with a 2xx", () => {
    expect(decideOutcome(answer(200), 9)).toEqual({ kind: "delivered" });
  });
});
