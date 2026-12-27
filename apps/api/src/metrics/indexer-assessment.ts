/** How far the indexer is from the network, and whether that is acceptable (I-08). Pure: the reader supplies the row and the clock. */

export type IndexerHealth = "ok" | "degraded" | "down" | "unknown";

/** The stream's row in `chain_cursors`, as far as lag is concerned. */
export interface CursorSnapshot {
  streamStatus: "running" | "gap";
  /** Ledger of the last event the indexer applied. */
  lastLedger: number;
  /** The node's tip when that page was read. NULL for a row older than the column. */
  latestLedger: number | null;
  updatedAt: Date;
}

export interface IndexerThresholds {
  /** Lag above this many ledgers is `degraded`. */
  lagDegradedLedgers: number;
  /** A cursor that has not moved for this long is `degraded`: the loop may be stuck even if the last known lag was small. */
  staleAfterSeconds: number;
}

export interface IndexerAssessment {
  health: IndexerHealth;
  /** Why the health is not `ok`. Empty when it is. Stable codes, safe to show to anyone. */
  reasons: IndexerReason[];
  streamStatus: "running" | "gap" | "absent";
  lastLedger: number | null;
  latestLedger: number | null;
  /** `latestLedger - lastLedger`, never negative; null when either side is unknown. */
  lagLedgers: number | null;
  /** Seconds since the cursor row was last written; null without a row. */
  cursorAgeSeconds: number | null;
}

export type IndexerReason = "gap" | "lag" | "stale" | "no_cursor" | "no_tip";

export function assessIndexer(snapshot: CursorSnapshot | null, now: Date, thresholds: IndexerThresholds): IndexerAssessment {
  if (snapshot === null) {
    return {
      health: "unknown",
      reasons: ["no_cursor"],
      streamStatus: "absent",
      lastLedger: null,
      latestLedger: null,
      lagLedgers: null,
      cursorAgeSeconds: null,
    };
  }
  const cursorAgeSeconds = Math.max(0, (now.getTime() - snapshot.updatedAt.getTime()) / 1000);
  const lagLedgers = snapshot.latestLedger === null ? null : Math.max(0, snapshot.latestLedger - snapshot.lastLedger);
  const reasons: IndexerReason[] = [];
  if (snapshot.streamStatus === "gap") reasons.push("gap");
  if (lagLedgers !== null && lagLedgers > thresholds.lagDegradedLedgers) reasons.push("lag");
  if (cursorAgeSeconds > thresholds.staleAfterSeconds) reasons.push("stale");
  if (lagLedgers === null) reasons.push("no_tip");

  let health: IndexerHealth;
  if (snapshot.streamStatus === "gap") health = "down";
  else if (reasons.includes("lag") || reasons.includes("stale")) health = "degraded";
  else if (lagLedgers === null) health = "unknown";
  else health = "ok";
  return {
    health,
    reasons,
    streamStatus: snapshot.streamStatus,
    lastLedger: snapshot.lastLedger,
    latestLedger: snapshot.latestLedger,
    lagLedgers,
    cursorAgeSeconds,
  };
}
