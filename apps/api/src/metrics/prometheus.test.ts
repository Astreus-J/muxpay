import { describe, expect, it } from "vitest";
import { assessIndexer } from "./indexer-assessment.js";
import type { IndexerStatusReport } from "./indexer-status.reader.js";
import { renderMetrics } from "./prometheus.js";
import { formatStatus, statusExitCode } from "./status-report.js";

const NOW = new Date("2026-12-21T12:00:00Z");
const THRESHOLDS = { lagDegradedLedgers: 20, staleAfterSeconds: 120 };

const report = (patch: Partial<IndexerStatusReport> = {}): IndexerStatusReport => ({
  indexer: assessIndexer({ streamStatus: "running", lastLedger: 1000, latestLedger: 1007, updatedAt: new Date(NOW.getTime() - 4000) }, NOW, THRESHOLDS),
  outbox: { pending: 3, oldestPendingAgeSeconds: 12.5 },
  ...patch,
});

describe("renderMetrics", () => {
  it("renders the gauges of the monitoring doc in the Prometheus text format", () => {
    const text = renderMetrics(report());
    expect(text).toContain("# HELP indexer_last_ledger ");
    expect(text).toContain("# TYPE indexer_last_ledger gauge\nindexer_last_ledger 1000\n");
    expect(text).toContain("\nnetwork_latest_ledger 1007\n");
    expect(text).toContain("\nindexer_lag_ledgers 7\n");
    expect(text).toContain("\nindexer_cursor_age_seconds 4\n");
    expect(text).toContain("\nindexer_stream_gap 0\n");
    expect(text).toContain("\nindexer_health 0\n");
    expect(text).toContain("\noutbox_pending 3\n");
    expect(text).toContain("\noutbox_oldest_pending_age_seconds 12.500\n");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("shows a gap as 1 and health as down (2)", () => {
    const indexer = assessIndexer({ streamStatus: "gap", lastLedger: 1000, latestLedger: 1007, updatedAt: NOW }, NOW, THRESHOLDS);
    const text = renderMetrics(report({ indexer }));
    expect(text).toContain("\nindexer_stream_gap 1\n");
    expect(text).toContain("\nindexer_health 2\n");
  });

  it("leaves out the sample of what is unknown instead of printing a zero that would read as caught up", () => {
    const text = renderMetrics({ indexer: assessIndexer(null, NOW, THRESHOLDS), outbox: null });
    for (const name of [
      "indexer_last_ledger",
      "network_latest_ledger",
      "indexer_lag_ledgers",
      "indexer_cursor_age_seconds",
      "indexer_stream_gap",
      "outbox_pending",
    ]) {
      expect(text).toContain(`# TYPE ${name} gauge\n`);
      expect(text).not.toMatch(new RegExp(`^${name} `, "m"));
    }
    expect(text).toContain("\nindexer_health -1\n");
  });
});

describe("statusExitCode", () => {
  it.each([
    ["ok", 0],
    ["degraded", 1],
    ["down", 1],
    ["unknown", 2],
  ] as const)("exits %s with %i", (health, code) => {
    expect(statusExitCode(health)).toBe(code);
  });
});

describe("formatStatus", () => {
  it("prints the lag and the outbox depth", () => {
    expect(formatStatus(report())).toEqual([
      "indexer         ok",
      "stream          running",
      "last ledger     1000",
      "network tip     1007",
      "lag             7 ledgers",
      "cursor moved    4 s ago",
      "outbox          3 pending, oldest 13 s",
    ]);
  });

  it("says unknown where it does not know, and points at accept-gap on a gap", () => {
    const lines = formatStatus({ indexer: assessIndexer(null, NOW, THRESHOLDS), outbox: null });
    expect(lines).toContain("indexer         unknown (no_cursor)");
    expect(lines).toContain("lag             unknown");
    expect(lines).toContain("cursor moved    never");
    expect(lines).toContain("outbox          unknown");

    const gap = assessIndexer({ streamStatus: "gap", lastLedger: 1, latestLedger: 50, updatedAt: NOW }, NOW, THRESHOLDS);
    expect(formatStatus({ indexer: gap, outbox: null }).join("\n")).toContain("accept-gap");
  });
});
