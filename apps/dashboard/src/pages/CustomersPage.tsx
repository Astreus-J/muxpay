import type { ReactNode } from "react";
import { PageHeader } from "../components/PageHeader.js";

/** Customers route placeholder. D-04 adds the list and detail views. */
export function CustomersPage(): ReactNode {
  return (
    <div>
      <PageHeader
        eyebrow="Customers"
        title="Customers"
        description="Customers, their allocated destinations, per-asset balances and payment history will live here."
      />

      <section className="rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/35 p-8">
        <p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Not built yet</p>
        <h2 className="mt-2 text-lg font-semibold text-white">Customer views placeholder</h2>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-400">
          The API client already exposes <code className="font-mono text-xs text-slate-300">listCustomers()</code> over the SDK. The list and detail screens
          belong to D-04.
        </p>
      </section>
    </div>
  );
}
