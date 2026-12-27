import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Payment, PaymentStatus } from "../api/types.js";
import { explorerTxUrl, formatAmount, shortId } from "./format.js";
import type { Lookups } from "./useDashboardFeed.js";

/** A status is a word with a square of its colour in front, the way a ledger flags a line. No pill, no tint. */
const STATUS_STYLE: Record<PaymentStatus, { readonly text: string; readonly square: string }> = {
  confirmed: { text: "text-verdigris", square: "bg-verdigris" },
  unattributed: { text: "text-ochre", square: "bg-ochre" },
  reversed: { text: "text-oxblood", square: "bg-oxblood" },
};

export function StatusBadge({ status }: { readonly status: PaymentStatus }): ReactNode {
  const style = STATUS_STYLE[status];
  return (
    <span data-status={status} className={`inline-flex items-center gap-2 text-[12px] font-semibold uppercase tracking-[0.1em] ${style.text}`}>
      <span aria-hidden="true" className={`size-2 ${style.square}`} />
      {status}
    </span>
  );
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
    return <p className="border border-dashed border-ink/30 p-6 text-sm text-ink-soft">No payments yet. New ones appear here within a few seconds.</p>;
  }

  return (
    <ul aria-label="Payments" className="sheet divide-y divide-rule">
      {payments.map((payment) => {
        const asset = lookups.assets.get(payment.assetId);
        const network = lookups.networks.get(payment.vaultId);
        const isNew = fresh.has(payment.id);
        const amountText = asset === undefined ? `${payment.amount} base units` : `${formatAmount(payment.amount, asset.decimals)} ${asset.code}`;
        return (
          <li
            key={payment.id}
            data-new={isNew ? "true" : undefined}
            className={`figures grid items-baseline gap-x-5 gap-y-1 border-l-[3px] px-4 py-3.5 text-sm md:grid-cols-[8.5rem_minmax(0,1fr)_minmax(0,14rem)_auto] ${isNew ? "border-vermilion bg-wash/60" : "border-transparent"}`}
          >
            <span className="flex items-center gap-3">
              <StatusBadge status={payment.status} />
            </span>
            <span className="flex flex-wrap items-baseline gap-x-3">
              {linkToDetail ? (
                <Link to={`/payments/${encodeURIComponent(payment.id)}`} className="link font-mono text-[15px] font-semibold !text-ink">
                  {amountText}
                  <span className="sr-only"> (open the payment)</span>
                </Link>
              ) : (
                <span className="font-mono text-[15px] font-semibold text-ink">{amountText}</span>
              )}
              {isNew ? <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-vermilion">New</span> : null}
            </span>
            <span className="truncate text-ink-soft" title={payment.customerId ?? undefined}>
              {payment.customerId === null ? "No customer" : `Customer ${shortId(payment.customerId)}`}
            </span>
            <span className="flex items-baseline gap-4 text-xs text-ink-faint md:justify-end">
              <time dateTime={payment.occurredAt}>{new Date(payment.occurredAt).toLocaleString()}</time>
              {network === undefined ? (
                <span className="font-mono" title={payment.txHash}>
                  {shortId(payment.txHash)}
                </span>
              ) : (
                <a href={explorerTxUrl(network, payment.txHash)} target="_blank" rel="noreferrer noopener" title={payment.txHash} className="link font-mono">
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
