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
        <p role="alert" className="mb-4 rounded-2xl border border-rose-400/30 bg-rose-400/10 p-4 text-sm text-rose-100">
          {error}
        </p>
      )}

      {listing === null ? (
        loading ? (
          <p className="text-sm text-slate-400">Loading customers…</p>
        ) : null
      ) : listing.customers.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/35 p-6 text-sm text-slate-400">No customers yet.</p>
      ) : (
        <>
          <ul aria-label="Customers" className="divide-y divide-slate-800 overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/50">
            {listing.customers.map((customer) => (
              <li key={customer.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm">
                <Link
                  to={`/customers/${customer.id}`}
                  className="font-medium text-slate-100 underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
                >
                  {customer.name ?? customer.externalId ?? `Customer ${shortId(customer.id)}`}
                </Link>
                {customer.externalId === null ? null : <span className="font-mono text-xs text-slate-400">{customer.externalId}</span>}
                <span className="ml-auto text-xs text-slate-500">
                  Since <time dateTime={customer.createdAt}>{new Date(customer.createdAt).toLocaleDateString()}</time>
                </span>
              </li>
            ))}
          </ul>
          {listing.nextCursor === null ? null : (
            <button
              type="button"
              disabled={loading}
              onClick={() => void load(listing.nextCursor ?? undefined)}
              className="mt-4 rounded-full border border-slate-700 px-4 py-2 text-sm text-slate-200 hover:border-slate-500 disabled:opacity-50"
            >
              {loading ? "Loading…" : "Load more customers"}
            </button>
          )}
        </>
      )}
    </div>
  );
}
