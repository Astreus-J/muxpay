import type { ReactNode } from "react";
import { PageHeader } from "../components/PageHeader.js";

/** Payments route placeholder. D-03 adds the polling feed; D-05 adds payment detail. */
export function PaymentsPage(): ReactNode {
  return (
    <div>
      <PageHeader
        eyebrow="Payments"
        title="Payments"
        description="The live payment feed will list incoming confirmed and unattributed payments here, polling every few seconds."
      />

      <section className="rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/35 p-8">
        <p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Not built yet</p>
        <h2 className="mt-2 text-lg font-semibold text-white">Payment feed placeholder</h2>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-400">
          The API client already exposes <code className="font-mono text-xs text-slate-300">listPayments()</code> over the SDK. The polling feed, status badges
          and explorer links belong to D-03.
        </p>
      </section>
    </div>
  );
}
