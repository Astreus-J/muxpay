import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { IndexerHealth } from "../api/types.js";
import { PageHeader } from "../components/PageHeader.js";
import { FeedStatus } from "../payments/FeedStatus.js";
import { PaymentFeed } from "../payments/PaymentFeed.js";
import { useDashboardFeed, useLookups, useNewIds } from "../payments/useDashboardFeed.js";
import { useApi, useSession } from "../session/SessionContext.js";

/** How many of the newest payments the overview lists; the Payments page lists the whole page. */
export const OVERVIEW_FEED_SIZE = 10;

const UPCOMING = [
  {
    title: "Customer balances",
    description: "Customers with their destinations, balances as the ledger reads them and payment history.",
    to: "/customers",
    linkLabel: "Open customers",
  },
  {
    title: "Integration settings",
    description: "Webhook endpoints and API key management, read-only first. Added in D-06.",
    to: "/settings",
    linkLabel: "Open settings",
  },
] as const;

function count(value: number | undefined): string {
  return value === undefined ? "—" : String(value);
}

const LAG_TONE: Record<IndexerHealth["health"], string> = {
  ok: "text-emerald-300",
  degraded: "text-amber-300",
  down: "text-rose-300",
  unknown: "text-slate-400",
};

function lagText(indexer: IndexerHealth | undefined): string {
  if (indexer === undefined || indexer.lagLedgers === null) return "—";
  return `${indexer.lagLedgers} ${indexer.lagLedgers === 1 ? "ledger" : "ledgers"}`;
}

function Card({ label, value, detail, tone }: { readonly label: string; readonly value: string; readonly detail: string; readonly tone?: string }): ReactNode {
  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-5">
      <p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">{label}</p>
      <p className={`mt-2 text-2xl font-semibold ${tone ?? "text-white"}`}>{value}</p>
      <p className="mt-1 text-xs leading-5 text-slate-500">{detail}</p>
    </div>
  );
}

/** The landing route: the counts, the indexer's lag and the newest payments, refreshed every few seconds. */
export function OverviewPage(): ReactNode {
  const { session } = useSession();
  const api = useApi();
  const feed = useDashboardFeed(api);
  const lookups = useLookups(api);
  const fresh = useNewIds(feed.data?.payments);
  const indexer = feed.data?.health?.indexer;

  return (
    <div>
      <PageHeader
        eyebrow="Live"
        title="Overview"
        description="Payments as the indexer books them, the ones no customer could be matched to, and how far the indexer is behind the network."
      />

      <section aria-label="Summary" className="grid gap-4 sm:grid-cols-3">
        <Card label="Payments" value={count(feed.data?.payments.length)} detail="Every payment this key can see." />
        <Card
          label="Unattributed"
          value={count(feed.data?.unattributedCount)}
          detail="Reached a vault without a known destination."
          tone={feed.data !== null && feed.data.unattributedCount > 0 ? "text-amber-300" : "text-white"}
        />
        <Card
          label="Indexer lag"
          value={lagText(indexer)}
          detail={
            indexer === undefined
              ? "The health probe could not be read."
              : `Indexer ${indexer.health}${indexer.lastLedger === null ? "" : ` · last ledger ${indexer.lastLedger}`}`
          }
          tone={LAG_TONE[indexer?.health ?? "unknown"]}
        />
      </section>

      <section aria-labelledby="latest-payments-title" className="mt-8">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
          <h2 id="latest-payments-title" className="text-base font-semibold text-white">
            Latest payments
          </h2>
          <FeedStatus updatedAt={feed.updatedAt} error={feed.error} />
        </div>
        {feed.data === null ? null : <PaymentFeed payments={feed.data.payments.slice(0, OVERVIEW_FEED_SIZE)} lookups={lookups} fresh={fresh} linkToDetail />}
        <Link
          to="/payments"
          className="mt-3 inline-flex items-center gap-1.5 text-sm font-medium text-emerald-300 transition hover:text-emerald-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
        >
          All payments <span aria-hidden="true">→</span>
        </Link>
      </section>

      <section aria-labelledby="session-status-title" className="mt-8 grid gap-4 sm:grid-cols-3">
        <div className="rounded-2xl border border-emerald-400/20 bg-emerald-400/[0.06] p-5 sm:col-span-2">
          <h2 id="session-status-title" className="text-sm font-semibold text-emerald-100">
            API connection verified
          </h2>
          <p className="mt-1 text-sm leading-6 text-slate-400">
            The SDK reached <code className="break-all font-mono text-xs text-slate-300">{session?.apiBaseUrl}</code> and read what the pasted key may do.
          </p>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-5">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Session</p>
          <p className="mt-2 text-lg font-semibold text-white">{session?.canWrite === true ? "Key can write" : "Read-only"}</p>
          <p className="mt-1 text-xs leading-5 text-slate-500">Key held in memory only. Refresh or disconnect to clear it.</p>
        </div>
      </section>

      <section aria-labelledby="next-pages-title" className="mt-8">
        <h2 id="next-pages-title" className="mb-4 text-base font-semibold text-white">
          More views
        </h2>
        <div className="grid gap-4 md:grid-cols-2">
          {UPCOMING.map((item) => (
            <article key={item.to} className="flex flex-col rounded-2xl border border-slate-800 bg-slate-900/50 p-5">
              <h3 className="text-sm font-semibold text-slate-100">{item.title}</h3>
              <p className="mt-2 flex-1 text-sm leading-6 text-slate-500">{item.description}</p>
              <Link
                to={item.to}
                className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium text-emerald-300 transition hover:text-emerald-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
              >
                {item.linkLabel}
                <span aria-hidden="true">→</span>
              </Link>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
