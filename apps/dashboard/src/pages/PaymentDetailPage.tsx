import { NotFoundError } from "@muxpay/sdk";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { dashboardErrorMessage } from "../api/errors.js";
import type { AccountType, Asset, Payment, PaymentPostings } from "../api/types.js";
import { PageHeader } from "../components/PageHeader.js";
import { explorerTxUrl, formatAmount, shortId } from "../payments/format.js";
import { StatusBadge } from "../payments/PaymentFeed.js";
import { useLookups } from "../payments/useDashboardFeed.js";
import { useApi } from "../session/SessionContext.js";

type Loaded =
  | { readonly state: "loading" }
  | { readonly state: "missing" }
  | { readonly state: "error"; readonly message: string }
  | { readonly state: "ready"; readonly payment: Payment; readonly postings: PaymentPostings };

const ACCOUNT_LABEL: Record<AccountType, string> = {
  vault_holdings: "Vault holdings",
  customer: "Customer",
  unattributed: "Unattributed pool",
  vault_outflows: "Vault outflows",
  reversal_payable: "Owed back (reversal)",
};

const KIND_LABEL = { payment: "Payment", reversal: "Reversal", adjustment: "Adjustment" } as const;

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

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }): ReactNode {
  return (
    <div className="px-4 py-3">
      <dt className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-1 break-all text-sm text-slate-100">{children}</dd>
    </div>
  );
}

const MONO = "font-mono";

/** Signed base units to text: a debit (positive) or a credit (negative), with the asset's code when it is known. */
function postingAmount(amount: string, asset: Asset | undefined): string {
  const text = asset === undefined ? amount : formatAmount(amount, asset.decimals);
  return `${amount.startsWith("-") ? "" : "+"}${text}${asset === undefined ? "" : ` ${asset.code}`}`;
}

/**
 * D-05: one payment with everything that proves it: the transaction (with a link to the explorer), the ledger it closed
 * in, the contract event, who paid and who was credited, and the ledger postings that book it (the payment's own journal,
 * then a reversal's or an adjustment's). Read when the page opens; nothing is computed here.
 */
export function PaymentDetailPage(): ReactNode {
  const { id = "" } = useParams();
  const api = useApi();
  const lookups = useLookups(api);
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });

  useEffect(() => {
    let active = true;
    setLoaded({ state: "loading" });
    Promise.all([api.getPayment(id), api.getPaymentPostings(id)])
      .then(([payment, postings]) => {
        if (active) setLoaded({ state: "ready", payment, postings });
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
    <Link to="/payments" className="text-sm text-emerald-300 hover:text-emerald-200">
      ← All payments
    </Link>
  );

  if (loaded.state === "loading") {
    return (
      <div>
        {back}
        <p className="mt-6 text-sm text-slate-400">Loading the payment…</p>
      </div>
    );
  }
  if (loaded.state !== "ready") {
    return (
      <div>
        {back}
        <p role="alert" className="mt-6 rounded-2xl border border-rose-400/30 bg-rose-400/10 p-4 text-sm text-rose-100">
          {loaded.state === "missing" ? "No payment with this id for this key's tenant." : loaded.message}
        </p>
      </div>
    );
  }

  const { payment, postings } = loaded;
  const asset = lookups.assets.get(payment.assetId);
  const network = lookups.networks.get(payment.vaultId);
  const amountText = asset === undefined ? `${payment.amount} base units` : `${formatAmount(payment.amount, asset.decimals)} ${asset.code}`;

  return (
    <div>
      {back}
      <PageHeader eyebrow="Payment" title={amountText} description={`Payment ${payment.id}, closed in ledger ${payment.ledger}.`} />

      <Section id="evidence" title="Chain evidence">
        <dl className="grid divide-y divide-slate-800 overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/50 sm:grid-cols-2 sm:divide-y-0">
          <Field label="Status">
            <StatusBadge status={payment.status} />
          </Field>
          <Field label="Amount">
            <span className={MONO}>{amountText}</span>
            {asset === undefined ? null : <span className={`${MONO} ml-2 text-xs text-slate-500`}>{payment.amount} base units</span>}
          </Field>
          <Field label="Transaction">
            <span className={MONO}>{payment.txHash}</span>
            {network === undefined ? null : (
              <a
                href={explorerTxUrl(network, payment.txHash)}
                target="_blank"
                rel="noreferrer noopener"
                className="ml-3 whitespace-nowrap text-emerald-300 hover:text-emerald-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
              >
                Open on the explorer
              </a>
            )}
          </Field>
          <Field label="Ledger">
            <span className={MONO}>{payment.ledger}</span>
          </Field>
          <Field label="Contract event">
            <span className={MONO}>{payment.eventId}</span>
          </Field>
          <Field label="Occurred">
            <time dateTime={payment.occurredAt}>{new Date(payment.occurredAt).toLocaleString()}</time>
            <span className={`${MONO} ml-2 text-xs text-slate-500`}>{payment.occurredAt}</span>
          </Field>
          <Field label="Paid by">{payment.from === null ? "No sender (a mint)" : <span className={MONO}>{payment.from}</span>}</Field>
          <Field label="Credited to">
            {payment.customerId === null ? (
              "No customer yet"
            ) : (
              <Link to={`/customers/${encodeURIComponent(payment.customerId)}`} className={`${MONO} text-emerald-300 hover:text-emerald-200`}>
                {payment.customerId}
              </Link>
            )}
          </Field>
          <Field label="Destination">
            {payment.destinationId === null ? "None: the transfer did not name one of ours" : <span className={MONO}>{payment.destinationId}</span>}
          </Field>
          <Field label="Vault">
            <span className={MONO}>{payment.vaultId}</span>
          </Field>
        </dl>
      </Section>

      <Section id="postings" title="Ledger postings">
        <p className="mb-3 text-sm text-slate-400">
          How the books recorded this payment. A positive amount debits the account, a negative one credits it, and every journal adds up to zero.
        </p>
        {postings.journals.length === 0 ? (
          <p className="text-sm text-slate-400">No journal for this payment.</p>
        ) : (
          <ol aria-labelledby="postings" className="space-y-4">
            {postings.journals.map((journal) => {
              const total = journal.postings.reduce((sum, posting) => sum + BigInt(posting.amount), 0n);
              return (
                <li key={journal.id} className="overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/50">
                  <p className="flex flex-wrap items-center gap-x-3 border-b border-slate-800 px-4 py-2 text-sm">
                    <span className="font-medium text-white">{KIND_LABEL[journal.kind]}</span>
                    <time dateTime={journal.createdAt} className="text-xs text-slate-500">
                      {new Date(journal.createdAt).toLocaleString()}
                    </time>
                    <span className={`ml-auto text-xs ${total === 0n ? "text-emerald-300" : "text-rose-300"}`}>
                      {total === 0n ? "balances to zero" : `does not balance: ${total.toString()}`}
                    </span>
                  </p>
                  <ul className="divide-y divide-slate-800">
                    {journal.postings.map((posting) => (
                      <li key={posting.id} className="flex flex-wrap items-baseline gap-x-4 px-4 py-2 text-sm">
                        <span className="text-slate-200">{ACCOUNT_LABEL[posting.account.type]}</span>
                        {posting.account.customerId === null ? null : (
                          <span className={`${MONO} text-xs text-slate-500`} title={posting.account.customerId}>
                            customer {shortId(posting.account.customerId)}
                          </span>
                        )}
                        {posting.account.vaultId === null ? null : (
                          <span className={`${MONO} text-xs text-slate-500`} title={posting.account.vaultId}>
                            vault {shortId(posting.account.vaultId)}
                          </span>
                        )}
                        <span className={`${MONO} ml-auto ${posting.amount.startsWith("-") ? "text-amber-200" : "text-slate-100"}`}>
                          {postingAmount(posting.amount, lookups.assets.get(posting.assetId))}
                        </span>
                      </li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ol>
        )}
      </Section>
    </div>
  );
}
