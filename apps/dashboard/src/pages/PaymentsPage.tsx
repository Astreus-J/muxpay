import type { ReactNode } from "react";
import { PageHeader } from "../components/PageHeader.js";
import { FeedStatus } from "../payments/FeedStatus.js";
import { PaymentFeed } from "../payments/PaymentFeed.js";
import { useDashboardFeed, useLookups, useNewIds } from "../payments/useDashboardFeed.js";
import { useApi } from "../session/SessionContext.js";

/** The live feed: every payment, newest first, refreshed every few seconds. D-05 adds payment detail. */
export function PaymentsPage(): ReactNode {
  const api = useApi();
  const feed = useDashboardFeed(api);
  const lookups = useLookups(api);
  const fresh = useNewIds(feed.data?.payments);

  return (
    <div>
      <PageHeader
        eyebrow="Payments"
        title="Payments"
        description="Incoming payments, newest first, with their status and a link to the transaction on the explorer. New ones appear without a refresh."
      />
      <div className="mb-4 flex justify-end">
        <FeedStatus updatedAt={feed.updatedAt} error={feed.error} />
      </div>
      {feed.data === null ? null : <PaymentFeed payments={feed.data.payments} lookups={lookups} fresh={fresh} linkToDetail />}
    </div>
  );
}
