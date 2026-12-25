import type { ReactNode } from "react";
import { dashboardErrorMessage } from "../api/errors.js";
import { POLL_INTERVAL_MS } from "./usePolling.js";

/** Live or not: when the last answer arrived, and the error of the last poll if it failed. */
export function FeedStatus({ updatedAt, error }: { readonly updatedAt: Date | null; readonly error: unknown }): ReactNode {
  if (error !== null) {
    return (
      <p role="status" className="text-xs text-rose-300">
        Could not refresh: {dashboardErrorMessage(error)} Showing the last answer; retrying.
      </p>
    );
  }
  return (
    <p role="status" className="flex items-center gap-1.5 text-xs text-slate-500">
      <span aria-hidden="true" className={`size-1.5 rounded-full ${updatedAt === null ? "bg-slate-600" : "animate-pulse bg-emerald-400"}`} />
      {updatedAt === null ? "Loading…" : `Live · refreshes every ${POLL_INTERVAL_MS / 1000} s · updated ${updatedAt.toLocaleTimeString()}`}
    </p>
  );
}
