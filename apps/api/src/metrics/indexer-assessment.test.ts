import { describe, expect, it } from "vitest";
import { assessIndexer, type CursorSnapshot, type IndexerThresholds } from "./indexer-assessment.js";

const NOW = new Date("2026-12-21T12:00:00Z");
const THRESHOLDS: IndexerThresholds = { lagDegradedLedgers: 20, staleAfterSeconds: 120 };
const secondsAgo = (s: number): Date => new Date(NOW.getTime() - s * 1000);

const snapshot = (patch: Partial<CursorSnapshot> = {}): CursorSnapshot => ({
  streamStatus: "running",
  lastLedger: 1000,
  latestLedger: 1003,
  updatedAt: secondsAgo(5),
  ...patch,
});

describe("assessIndexer", () => {
  it("is ok when the indexer is a few ledgers behind and moved recently", () => {
    expect(assessIndexer(snapshot(), NOW, THRESHOLDS)).toEqual({
      health: "ok",
      reasons: [],
      streamStatus: "running",
      lastLedger: 1000,
      latestLedger: 1003,
      lagLedgers: 3,
      cursorAgeSeconds: 5,
    });
  });

  it.each([
    [20, "ok"],
    [21, "degraded"],
  ] as const)("a lag of %i ledgers is %s: the threshold itself is still fine", (lag, health) => {
    expect(assessIndexer(snapshot({ latestLedger: 1000 + lag }), NOW, THRESHOLDS).health).toBe(health);
  });

  it("names the lag as the reason when it is the lag", () => {
    expect(assessIndexer(snapshot({ latestLedger: 1500 }), NOW, THRESHOLDS)).toMatchObject({ health: "degraded", reasons: ["lag"], lagLedgers: 500 });
  });

  it.each([
    [120, "ok"],
    [121, "degraded"],
  ] as const)("a cursor that last moved %i s ago is %s", (age, health) => {
    expect(assessIndexer(snapshot({ updatedAt: secondsAgo(age) }), NOW, THRESHOLDS).health).toBe(health);
  });

  it("is degraded for a stale cursor even when the last known lag was zero", () => {
    expect(assessIndexer(snapshot({ latestLedger: 1000, updatedAt: secondsAgo(600) }), NOW, THRESHOLDS)).toMatchObject({
      health: "degraded",
      reasons: ["stale"],
      lagLedgers: 0,
    });
  });

  it("lists both reasons when it lags and has stalled", () => {
    expect(assessIndexer(snapshot({ latestLedger: 5000, updatedAt: secondsAgo(600) }), NOW, THRESHOLDS).reasons).toEqual(["lag", "stale"]);
  });

  it("is down on a gap, whatever the lag", () => {
    expect(assessIndexer(snapshot({ streamStatus: "gap" }), NOW, THRESHOLDS)).toMatchObject({ health: "down", reasons: ["gap"], streamStatus: "gap" });
    expect(assessIndexer(snapshot({ streamStatus: "gap", latestLedger: 9000, updatedAt: secondsAgo(900) }), NOW, THRESHOLDS)).toMatchObject({
      health: "down",
      reasons: ["gap", "lag", "stale"],
    });
  });

  it("never reports a negative lag when the tip is older than the cursor", () => {
    expect(assessIndexer(snapshot({ latestLedger: 990 }), NOW, THRESHOLDS)).toMatchObject({ health: "ok", lagLedgers: 0 });
  });

  it("does not guess a lag for a row written before the tip was stored", () => {
    expect(assessIndexer(snapshot({ latestLedger: null }), NOW, THRESHOLDS)).toMatchObject({
      health: "unknown",
      reasons: ["no_tip"],
      lagLedgers: null,
      latestLedger: null,
    });
  });

  it("is unknown before the first page", () => {
    expect(assessIndexer(null, NOW, THRESHOLDS)).toEqual({
      health: "unknown",
      reasons: ["no_cursor"],
      streamStatus: "absent",
      lastLedger: null,
      latestLedger: null,
      lagLedgers: null,
      cursorAgeSeconds: null,
    });
  });

  it("treats a clock a little behind the database as an age of zero, not a negative one", () => {
    expect(assessIndexer(snapshot({ updatedAt: new Date(NOW.getTime() + 3000) }), NOW, THRESHOLDS).cursorAgeSeconds).toBe(0);
  });
});
