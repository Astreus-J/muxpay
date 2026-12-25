import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { PageHeader } from "../components/PageHeader.js";
import { useSession } from "../session/SessionContext.js";

const UPCOMING = [
  {
    title: "Live payment feed",
    description: "Incoming confirmed and unattributed payments, with status badges and explorer links. Added in D-03.",
    to: "/payments",
    linkLabel: "Open payments",
  },
  {
    title: "Customer balances",
    description: "Customers with their destinations, balances and payment history. Added in D-04.",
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

/** The landing route. For D-01 it proves the session and layout; D-03 adds the live feed and cards. */
export function OverviewPage(): ReactNode {
  const { session } = useSession();

  return (
    <div>
      <PageHeader
        eyebrow="Scaffold"
        title="Overview"
        description="The dashboard shell is running on the SDK-backed read-only session. Live payment cards and the polling feed arrive with D-03."
      />

      <section aria-labelledby="session-status-title" className="grid gap-4 sm:grid-cols-3">
        <div className="rounded-2xl border border-emerald-400/20 bg-emerald-400/[0.06] p-5 sm:col-span-2">
          <div className="flex items-start gap-3">
            <span aria-hidden="true" className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-emerald-400/15 text-emerald-300">
              <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m5 12 4.5 4.5L19 7" />
              </svg>
            </span>
            <div>
              <h2 id="session-status-title" className="text-sm font-semibold text-emerald-100">
                API connection verified
              </h2>
              <p className="mt-1 text-sm leading-6 text-slate-400">
                The SDK reached <code className="break-all font-mono text-xs text-slate-300">{session?.apiBaseUrl}</code> and read what the pasted key may do.
              </p>
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-5">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Session</p>
          <p className="mt-2 text-lg font-semibold text-white">{session?.canWrite === true ? "Key can write" : "Read-only"}</p>
          <p className="mt-1 text-xs leading-5 text-slate-500">Key held in memory only. Refresh or disconnect to clear it.</p>
        </div>
      </section>

      <section aria-labelledby="next-pages-title" className="mt-8">
        <div className="mb-4 flex items-end justify-between gap-4">
          <div>
            <h2 id="next-pages-title" className="text-base font-semibold text-white">
              Routes ready for the next slices
            </h2>
            <p className="mt-1 text-sm text-slate-500">These pages are intentional empty states until their issues land.</p>
          </div>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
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
