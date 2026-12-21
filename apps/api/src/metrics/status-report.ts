import type { IndexerHealth } from "./indexer-assessment.js";
import type { IndexerStatusReport } from "./indexer-status.reader.js";

/** What `node dist/cli/status.js` exits with, so a script can act on it: 0 healthy, 1 degraded or down, 2 cannot tell. */
export const statusExitCode = (health: IndexerHealth): 0 | 1 | 2 => (health === "ok" ? 0 : health === "unknown" ? 2 : 1);

const pad = (label: string): string => label.padEnd(16);
const orUnknown = (value: number | null, unit = ""): string => (value === null ? "unknown" : `${value}${unit}`);

/** The lines `npm run status` prints: what an operator wants to see at a glance during the demo. */
export function formatStatus(report: IndexerStatusReport): string[] {
  const { indexer, outbox } = report;
  const lines = [
    `${pad("indexer")}${indexer.health}${indexer.reasons.length > 0 ? ` (${indexer.reasons.join(", ")})` : ""}`,
    `${pad("stream")}${indexer.streamStatus}`,
    `${pad("last ledger")}${orUnknown(indexer.lastLedger)}`,
    `${pad("network tip")}${orUnknown(indexer.latestLedger)}`,
    `${pad("lag")}${orUnknown(indexer.lagLedgers, " ledgers")}`,
    `${pad("cursor moved")}${indexer.cursorAgeSeconds === null ? "never" : `${Math.round(indexer.cursorAgeSeconds)} s ago`}`,
    `${pad("outbox")}${outbox === null ? "unknown" : `${outbox.pending} pending, oldest ${Math.round(outbox.oldestPendingAgeSeconds)} s`}`,
  ];
  if (indexer.streamStatus === "gap")
    lines.push("", "The stream has a gap. Accept it with `node dist/cli/accept-gap.js` once you have decided to give those ledgers up.");
  return lines;
}
