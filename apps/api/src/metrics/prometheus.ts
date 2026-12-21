import type { IndexerHealth } from "./indexer-assessment.js";
import type { IndexerStatusReport } from "./indexer-status.reader.js";

interface Gauge {
  name: string;
  help: string;
  /** Omitted when the value is unknown: a missing sample is honest, a zero would read as "caught up". */
  value: number | null;
}

const HEALTH_VALUE: Record<IndexerHealth, number> = { ok: 0, degraded: 1, down: 2, unknown: -1 };

/** Prometheus text exposition format 0.0.4 for the signals of `docs/operations/monitoring.md`. */
export function renderMetrics(report: IndexerStatusReport): string {
  const { indexer, outbox } = report;
  const gauges: Gauge[] = [
    { name: "indexer_last_ledger", help: "Ledger of the last event the indexer applied.", value: indexer.lastLedger },
    { name: "network_latest_ledger", help: "The node's latest ledger when the indexer last read a page.", value: indexer.latestLedger },
    { name: "indexer_lag_ledgers", help: "Ledgers between the node's tip and the last applied event.", value: indexer.lagLedgers },
    { name: "indexer_cursor_age_seconds", help: "Seconds since the indexer last advanced its cursor.", value: indexer.cursorAgeSeconds },
    {
      name: "indexer_stream_gap",
      help: "1 when the event stream has an unaccepted gap, else 0.",
      value: indexer.streamStatus === "absent" ? null : Number(indexer.streamStatus === "gap"),
    },
    { name: "indexer_health", help: "Indexer health: 0 ok, 1 degraded, 2 down, -1 unknown.", value: HEALTH_VALUE[indexer.health] },
    { name: "outbox_pending", help: "Webhook deliveries waiting to be sent.", value: outbox?.pending ?? null },
    { name: "outbox_oldest_pending_age_seconds", help: "Age of the oldest pending webhook delivery.", value: outbox?.oldestPendingAgeSeconds ?? null },
  ];
  return gauges.map(renderGauge).join("");
}

function renderGauge({ name, help, value }: Gauge): string {
  const header = `# HELP ${name} ${help}\n# TYPE ${name} gauge\n`;
  return value === null ? header : `${header}${name} ${Number.isInteger(value) ? value : value.toFixed(3)}\n`;
}
