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

function count(value: number | undefined): string {
  return value === undefined ? "—" : String(value);
}

const LAG_TONE: Record<IndexerHealth["health"], string> = {
  ok: "text-verdigris",
  degraded: "text-ochre",
  down: "text-oxblood",
  unknown: "text-ink-faint",
};

function lagText(indexer: IndexerHealth | undefined): string {
  if (indexer === undefined || indexer.lagLedgers === null) return "—";
  return `${indexer.lagLedgers} ${indexer.lagLedgers === 1 ? "ledger" : "ledgers"}`;
}

/** One column of the summary strip: a label, a figure in the serif and a line of detail. Columns are divided by hairlines, not boxed. */
function Figure({
  label,
  value,
  detail,
  tone,
}: {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
  readonly tone?: string;
}): ReactNode {
  return (
    <div className="px-1 py-5 sm:px-6 sm:first:pl-0 sm:last:pr-0">
      <p className="folio">{label}</p>
      <p className={`figures mt-2 font-serif text-4xl font-semibold leading-none ${tone ?? "text-ink"}`}>{value}</p>
      <p className="mt-2 text-xs leading-5 text-ink-faint">{detail}</p>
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

      <section aria-label="Summary" className="grid divide-y divide-rule border-y border-ink sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        <Figure label="Payments" value={count(feed.data?.payments.length)} detail="Every payment this key can see." />
        <Figure
          label="Unattributed"
          value={count(feed.data?.unattributedCount)}
          detail="Reached a vault without a known destination."
          tone={feed.data !== null && feed.data.unattributedCount > 0 ? "text-ochre" : "text-ink"}
        />
        <Figure
          label="Indexer lag"
          value={lagText(indexer)}
          detail={
            indexer === undefined
              ? "The health probe could not be read."
              : `Indexer ${indexer.health}${indexer.lastLedger === null ? "" : ` · last ledger ${indexer.lastLedger}`}`
          }
          tone={LAG_TONE[indexer?.health ?? "unknown"]}
        />
        <Figure
          label="Session"
          value={session?.canWrite === true ? "Key can write" : "Read-only"}
          detail="Key held in memory only. Refresh or disconnect to clear it."
          tone={session?.canWrite === true ? "text-ochre" : "text-ink"}
        />
      </section>

      <section aria-labelledby="latest-payments-title" className="mt-12">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
          <h2 id="latest-payments-title" className="font-serif text-2xl font-semibold text-ink">
            Latest payments
          </h2>
          <FeedStatus updatedAt={feed.updatedAt} error={feed.error} />
        </div>
        {feed.data === null ? null : <PaymentFeed payments={feed.data.payments.slice(0, OVERVIEW_FEED_SIZE)} lookups={lookups} fresh={fresh} linkToDetail />}
        <Link to="/payments" className="link mt-4 inline-flex items-center gap-1.5 text-sm">
          All payments <span aria-hidden="true">→</span>
        </Link>
      </section>
    </div>
  );
}
