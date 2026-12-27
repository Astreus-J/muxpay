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
    <section aria-labelledby={id} className="mt-12">
      <h2 id={id} className="mb-4 border-b border-ink pb-2 font-serif text-2xl font-semibold text-ink">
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
    <Link to="/customers" className="link mb-6 inline-block text-sm">
      ← All customers
    </Link>
  );

  if (loaded.state === "loading") {
    return (
      <div>
        {back}
        <p className="mt-6 text-sm text-ink-faint">Loading the customer…</p>
      </div>
    );
  }
  if (loaded.state !== "ready") {
    return (
      <div>
        {back}
        <p role="alert" className="mt-6 border-2 border-oxblood bg-sheet p-4 text-sm text-oxblood">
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
          <p className="text-sm text-ink-soft">Nothing credited yet.</p>
        ) : (
          <ul aria-labelledby="balances" className="sheet grid divide-y divide-rule sm:grid-cols-2 sm:divide-x sm:divide-y-0 lg:grid-cols-3">
            {balances.balances.map((balance) => {
              const asset = lookups.assets.get(balance.assetId);
              return (
                <li key={balance.assetId} className="px-6 py-5">
                  <p className="figures font-serif text-4xl font-semibold leading-none text-ink">
                    {asset === undefined ? balance.amount : formatAmount(balance.amount, asset.decimals)}{" "}
                    <span className="folio !text-xs">{asset?.code ?? "base units"}</span>
                  </p>
                  <p className="mt-2 font-mono text-xs text-ink-faint" title={`Asset ${balance.assetId}`}>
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
          <p className="text-sm text-ink-soft">No destination allocated yet.</p>
        ) : (
          <ul aria-labelledby="destinations" className="sheet divide-y divide-rule">
            {destinations.map((destination) => (
              <li key={destination.id} className="px-4 py-4 text-sm">
                <p className="break-all font-mono text-[13px] text-ink">{destination.wAddress}</p>
                <p className="mt-1.5 text-xs text-ink-faint">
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
        <p className="mb-3 text-sm text-ink-soft">
          {total === payments.length ? `${total} payment${total === 1 ? "" : "s"}, newest first.` : `The newest ${payments.length} of ${total} payments.`}
        </p>
        <PaymentFeed payments={payments} lookups={lookups} fresh={NO_FRESH} linkToDetail />
      </Section>
    </div>
  );
}
