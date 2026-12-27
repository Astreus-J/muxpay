import type { ReactNode } from "react";
import { dashboardErrorMessage } from "../api/errors.js";
import { POLL_INTERVAL_MS } from "./usePolling.js";

/** Live or not: when the last answer arrived, and the error of the last poll if it failed. */
export function FeedStatus({ updatedAt, error }: { readonly updatedAt: Date | null; readonly error: unknown }): ReactNode {
  if (error !== null) {
    return (
      <p role="status" className="text-xs font-medium text-bad">
        Could not refresh: {dashboardErrorMessage(error)} Showing the last answer; retrying.
      </p>
    );
  }
  return (
    <p role="status" className="figures flex items-center gap-2 text-xs text-fg-faint">
      <span aria-hidden="true" className={`size-2 ${updatedAt === null ? "bg-line" : "animate-pulse bg-gold"}`} />
      {updatedAt === null ? "Loading…" : `Live · refreshes every ${POLL_INTERVAL_MS / 1000} s · updated ${updatedAt.toLocaleTimeString()}`}
    </p>
  );
}
