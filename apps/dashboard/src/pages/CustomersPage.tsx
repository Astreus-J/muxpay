import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { dashboardErrorMessage } from "../api/errors.js";
import type { Customer } from "../api/types.js";
import { PageHeader } from "../components/PageHeader.js";
import { shortId } from "../payments/format.js";
import { useApi } from "../session/SessionContext.js";

export const CUSTOMERS_PAGE_SIZE = 50;

interface Listing {
  readonly customers: readonly Customer[];
  readonly nextCursor: string | null;
}

/** D-04: the tenant's customers, oldest first as the API lists them, a page at a time. Each opens its detail page. */
export function CustomersPage(): ReactNode {
  const api = useApi();
  const [listing, setListing] = useState<Listing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (cursor?: string) => {
      setLoading(true);
      setError(null);
      try {
        const page = await api.listCustomers({ limit: CUSTOMERS_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) });
        setListing((previous) => ({
          customers: cursor === undefined || previous === null ? page.data : [...previous.customers, ...page.data],
          nextCursor: page.nextCursor,
        }));
      } catch (caught) {
        setError(dashboardErrorMessage(caught));
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div>
      <PageHeader
        eyebrow="Customers"
        title="Customers"
        description="Every customer of this tenant. Open one for its destinations, its balances as the ledger reads them and its payment history."
      />

      {error === null ? null : (
        <p role="alert" className="mb-4 border-2 border-bad bg-panel p-4 text-sm text-bad">
          {error}
        </p>
      )}

      {listing === null ? (
        loading ? (
          <p className="text-sm text-fg-faint">Loading customers…</p>
        ) : null
      ) : listing.customers.length === 0 ? (
        <p className="border border-dashed border-fg/30 p-6 text-sm text-fg-soft">No customers yet.</p>
      ) : (
        <>
          <ul aria-label="Customers" className="sheet divide-y divide-line">
            {listing.customers.map((customer) => (
              <li key={customer.id} className="flex flex-wrap items-baseline gap-x-5 gap-y-1 px-4 py-3.5 text-sm">
                <Link to={`/customers/${customer.id}`} className="link font-serif text-lg !text-fg">
                  {customer.name ?? customer.externalId ?? `Customer ${shortId(customer.id)}`}
                </Link>
                {customer.externalId === null ? null : <span className="font-mono text-xs text-fg-faint">{customer.externalId}</span>}
                <span className="figures ml-auto text-xs text-fg-faint">
                  Since <time dateTime={customer.createdAt}>{new Date(customer.createdAt).toLocaleDateString()}</time>
                </span>
              </li>
            ))}
          </ul>
          {listing.nextCursor === null ? null : (
            <button type="button" disabled={loading} onClick={() => void load(listing.nextCursor ?? undefined)} className="btn-line mt-4">
              {loading ? "Loading…" : "Load more customers"}
            </button>
          )}
        </>
      )}
    </div>
  );
}
