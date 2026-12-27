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
    <section aria-labelledby={id} className="mt-12">
      <h2 id={id} className="mb-4 border-b border-ink pb-2 font-serif text-2xl font-semibold text-ink">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }): ReactNode {
  return (
    <div className="grid gap-x-6 gap-y-1 px-5 py-3.5 sm:grid-cols-[9rem_minmax(0,1fr)]">
      <dt className="folio pt-0.5">{label}</dt>
      <dd className="figures break-all text-sm text-ink">{children}</dd>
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
    <Link to="/payments" className="link mb-6 inline-block text-sm">
      ← All payments
    </Link>
  );

  if (loaded.state === "loading") {
    return (
      <div>
        {back}
        <p className="mt-6 text-sm text-ink-faint">Loading the payment…</p>
      </div>
    );
  }
  if (loaded.state !== "ready") {
    return (
      <div>
        {back}
        <p role="alert" className="mt-6 border-2 border-oxblood bg-sheet p-4 text-sm text-oxblood">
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
        <dl className="sheet divide-y divide-rule">
          <Field label="Status">
            <StatusBadge status={payment.status} />
          </Field>
          <Field label="Amount">
            <span className={MONO}>{amountText}</span>
            {asset === undefined ? null : <span className={`${MONO} ml-2 text-xs text-ink-faint`}>{payment.amount} base units</span>}
          </Field>
          <Field label="Transaction">
            <span className={MONO}>{payment.txHash}</span>
            {network === undefined ? null : (
              <a href={explorerTxUrl(network, payment.txHash)} target="_blank" rel="noreferrer noopener" className="link ml-3 whitespace-nowrap">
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
            <span className={`${MONO} ml-2 text-xs text-ink-faint`}>{payment.occurredAt}</span>
          </Field>
          <Field label="Paid by">{payment.from === null ? "No sender (a mint)" : <span className={MONO}>{payment.from}</span>}</Field>
          <Field label="Credited to">
            {payment.customerId === null ? (
              "No customer yet"
            ) : (
              <Link to={`/customers/${encodeURIComponent(payment.customerId)}`} className={`${MONO} link`}>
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
        <p className="mb-4 max-w-2xl text-sm leading-6 text-ink-soft">
          How the books recorded this payment. A positive amount debits the account, a negative one credits it, and every journal adds up to zero.
        </p>
        {postings.journals.length === 0 ? (
          <p className="text-sm text-ink-soft">No journal for this payment.</p>
        ) : (
          <ol aria-labelledby="postings" className="space-y-4">
            {postings.journals.map((journal) => {
              const total = journal.postings.reduce((sum, posting) => sum + BigInt(posting.amount), 0n);
              return (
                <li key={journal.id} className="sheet">
                  <p className="flex flex-wrap items-baseline gap-x-4 border-b border-ink px-5 py-2.5 text-sm">
                    <span className="font-serif text-base font-semibold text-ink">{KIND_LABEL[journal.kind]}</span>
                    <time dateTime={journal.createdAt} className="figures text-xs text-ink-faint">
                      {new Date(journal.createdAt).toLocaleString()}
                    </time>
                    <span className={`ml-auto text-xs font-semibold uppercase tracking-[0.1em] ${total === 0n ? "text-verdigris" : "text-oxblood"}`}>
                      {total === 0n ? "balances to zero" : `does not balance: ${total.toString()}`}
                    </span>
                  </p>
                  <ul className="divide-y divide-rule">
                    {journal.postings.map((posting) => {
                      const credit = posting.amount.startsWith("-");
                      return (
                        <li key={posting.id} className={`figures flex flex-wrap items-baseline gap-x-4 py-2.5 pr-5 text-sm ${credit ? "pl-12" : "pl-5"}`}>
                          <span className="text-ink">
                            {credit ? <span className="mr-2 text-ink-faint">to</span> : null}
                            {ACCOUNT_LABEL[posting.account.type]}
                          </span>
                          {posting.account.customerId === null ? null : (
                            <span className={`${MONO} text-xs text-ink-faint`} title={posting.account.customerId}>
                              customer {shortId(posting.account.customerId)}
                            </span>
                          )}
                          {posting.account.vaultId === null ? null : (
                            <span className={`${MONO} text-xs text-ink-faint`} title={posting.account.vaultId}>
                              vault {shortId(posting.account.vaultId)}
                            </span>
                          )}
                          <span className={`${MONO} ml-auto font-semibold ${credit ? "text-ochre" : "text-ink"}`}>
                            {postingAmount(posting.amount, lookups.assets.get(posting.assetId))}
                          </span>
                        </li>
                      );
                    })}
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
