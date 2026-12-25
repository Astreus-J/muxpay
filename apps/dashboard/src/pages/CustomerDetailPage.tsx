import { NotFoundError } from "@muxpay/sdk";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { dashboardErrorMessage } from "../api/errors.js";
import type { Customer, CustomerBalances, Destination, Payment } from "../api/types.js";
import { PageHeader } from "../components/PageHeader.js";
import { formatAmount, shortId } from "../payments/format.js";
import { PaymentFeed } from "../payments/PaymentFeed.js";
import { useLookups } from "../payments/useDashboardFeed.js";
import { useApi } from "../session/SessionContext.js";

type Loaded =
  | { readonly state: "loading" }
  | { readonly state: "missing" }
  | { readonly state: "error"; readonly message: string }
  | {
      readonly state: "ready";
      readonly customer: Customer;
      readonly balances: CustomerBalances;
      readonly destinations: readonly Destination[];
      readonly payments: readonly Payment[];
      readonly total: number;
    };

const NO_FRESH: ReadonlySet<string> = new Set();

function Section({ id, title, children }: { readonly id: string; readonly title: string; readonly children: ReactNode }): ReactNode {
  return (
    <section aria-labelledby={id} className="mt-8">
      <h2 id={id} className="mb-3 text-lg font-semibold text-white">
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * D-04: one customer, read when the page opens: its balances exactly as the API returns them (from the ledger, never
 * summed here), its destinations with the `W...` addresses payers send to, and its payments, newest first.
 */
export function CustomerDetailPage(): ReactNode {
  const { id = "" } = useParams();
  const api = useApi();
  const lookups = useLookups(api);
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });

  useEffect(() => {
    let active = true;
    setLoaded({ state: "loading" });
    Promise.all([api.getCustomer(id), api.getCustomerBalances(id), api.listCustomerDestinations(id), api.listCustomerPayments(id)])
      .then(([customer, balances, destinations, history]) => {
        if (active) setLoaded({ state: "ready", customer, balances, destinations, payments: history.payments, total: history.total });
      })
      .catch((error: unknown) => {
        if (!active) return;
        setLoaded(error instanceof NotFoundError ? { state: "missing" } : { state: "error", message: dashboardErrorMessage(error) });
      });
    return () => {
      active = false;
    };
  }, [api, id]);

  const back = (
    <Link to="/customers" className="text-sm text-emerald-300 hover:text-emerald-200">
      ← All customers
    </Link>
  );

  if (loaded.state === "loading") {
    return (
      <div>
        {back}
        <p className="mt-6 text-sm text-slate-400">Loading the customer…</p>
      </div>
    );
  }
  if (loaded.state !== "ready") {
    return (
      <div>
        {back}
        <p role="alert" className="mt-6 rounded-2xl border border-rose-400/30 bg-rose-400/10 p-4 text-sm text-rose-100">
          {loaded.state === "missing" ? "No customer with this id for this key's tenant." : loaded.message}
        </p>
      </div>
    );
  }

  const { customer, balances, destinations, payments, total } = loaded;
  return (
    <div>
      {back}
      <PageHeader
        eyebrow="Customer"
        title={customer.name ?? customer.externalId ?? `Customer ${shortId(customer.id)}`}
        description={`${customer.externalId === null ? "No external id" : `External id ${customer.externalId}`} · customer ${customer.id}`}
      />

      <Section id="balances" title="Balances">
        {balances.balances.length === 0 ? (
          <p className="text-sm text-slate-400">Nothing credited yet.</p>
        ) : (
          <ul aria-labelledby="balances" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {balances.balances.map((balance) => {
              const asset = lookups.assets.get(balance.assetId);
              return (
                <li key={balance.assetId} className="rounded-2xl border border-slate-800 bg-slate-900/50 p-4">
                  <p className="font-mono text-2xl font-semibold text-white">
                    {asset === undefined ? balance.amount : formatAmount(balance.amount, asset.decimals)}{" "}
                    <span className="text-sm text-slate-400">{asset?.code ?? "base units"}</span>
                  </p>
                  <p className="mt-1 font-mono text-xs text-slate-500" title={`Asset ${balance.assetId}`}>
                    {balance.amount} base units
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <Section id="destinations" title="Destinations">
        {destinations.length === 0 ? (
          <p className="text-sm text-slate-400">No destination allocated yet.</p>
        ) : (
          <ul aria-labelledby="destinations" className="divide-y divide-slate-800 overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/50">
            {destinations.map((destination) => (
              <li key={destination.id} className="px-4 py-3 text-sm">
                <p className="break-all font-mono text-slate-100">{destination.wAddress}</p>
                <p className="mt-1 text-xs text-slate-500">
                  {destination.label === null ? "" : `${destination.label} · `}mux id <span className="font-mono">{destination.muxId}</span> · vault{" "}
                  <span className="font-mono" title={destination.vaultId}>
                    {shortId(destination.vaultId)}
                  </span>
                </p>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section id="history" title="Payment history">
        <p className="mb-3 text-sm text-slate-400">
          {total === payments.length ? `${total} payment${total === 1 ? "" : "s"}, newest first.` : `The newest ${payments.length} of ${total} payments.`}
        </p>
        <PaymentFeed payments={payments} lookups={lookups} fresh={NO_FRESH} linkToDetail />
      </Section>
    </div>
  );
}
