import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Payment, PaymentStatus } from "../api/types.js";
import { explorerTxUrl, formatAmount, shortId } from "./format.js";
import type { Lookups } from "./useDashboardFeed.js";

const STATUS_STYLE: Record<PaymentStatus, string> = {
  confirmed: "border-emerald-400/30 bg-emerald-400/10 text-emerald-200",
  unattributed: "border-amber-400/30 bg-amber-400/10 text-amber-200",
  reversed: "border-rose-400/30 bg-rose-400/10 text-rose-200",
};

export function StatusBadge({ status }: { readonly status: PaymentStatus }): ReactNode {
  return <span className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${STATUS_STYLE[status]}`}>{status}</span>;
}

interface PaymentFeedProps {
  readonly payments: readonly Payment[];
  readonly lookups: Lookups;
  readonly fresh: ReadonlySet<string>;
  /** Link each amount to the payment's page (D-05). Needs a router, so it is off by default. */
  readonly linkToDetail?: boolean;
}

/** Newest first, as the API returns them. Every row links to its transaction on the explorer when the network is known. */
export function PaymentFeed({ payments, lookups, fresh, linkToDetail = false }: PaymentFeedProps): ReactNode {
  if (payments.length === 0) {
    return (
      <p className="rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/35 p-6 text-sm text-slate-400">
        No payments yet. New ones appear here within a few seconds.
      </p>
    );
  }

  return (
    <ul aria-label="Payments" className="divide-y divide-slate-800 overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/50">
      {payments.map((payment) => {
        const asset = lookups.assets.get(payment.assetId);
        const network = lookups.networks.get(payment.vaultId);
        const isNew = fresh.has(payment.id);
        const amountText = asset === undefined ? `${payment.amount} base units` : `${formatAmount(payment.amount, asset.decimals)} ${asset.code}`;
        return (
          <li
            key={payment.id}
            data-new={isNew ? "true" : undefined}
            className={`flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-sm ${isNew ? "bg-emerald-400/[0.06]" : ""}`}
          >
            <StatusBadge status={payment.status} />
            {linkToDetail ? (
              <Link
                to={`/payments/${encodeURIComponent(payment.id)}`}
                className="font-mono text-slate-100 underline decoration-slate-600 underline-offset-4 hover:text-white hover:decoration-emerald-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
              >
                {amountText}
                <span className="sr-only"> (open the payment)</span>
              </Link>
            ) : (
              <span className="font-mono text-slate-100">{amountText}</span>
            )}
            <span className="text-slate-400" title={payment.customerId ?? undefined}>
              {payment.customerId === null ? "No customer" : `Customer ${shortId(payment.customerId)}`}
            </span>
            {isNew ? <span className="text-[11px] font-semibold uppercase tracking-wide text-emerald-300">New</span> : null}
            <span className="ml-auto flex items-center gap-3 text-xs text-slate-500">
              <time dateTime={payment.occurredAt}>{new Date(payment.occurredAt).toLocaleString()}</time>
              {network === undefined ? (
                <span className="font-mono" title={payment.txHash}>
                  {shortId(payment.txHash)}
                </span>
              ) : (
                <a
                  href={explorerTxUrl(network, payment.txHash)}
                  target="_blank"
                  rel="noreferrer noopener"
                  title={payment.txHash}
                  className="font-mono text-emerald-300 hover:text-emerald-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
                >
                  {shortId(payment.txHash)}
                  <span className="sr-only"> (open the transaction on the explorer)</span>
                </a>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
