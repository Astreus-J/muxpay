import type { ReactNode } from "react";
import { PageHeader } from "../components/PageHeader.js";
import { useSession } from "../session/SessionContext.js";

/** Session details and the placeholder for integration settings (D-06). */
export function SettingsPage(): ReactNode {
  const { session, disconnect } = useSession();

  return (
    <div>
      <PageHeader eyebrow="Settings" title="Settings" description="The current read-only session and, later, webhook endpoints and API key management." />

      <div className="grid gap-4 lg:grid-cols-2">
        <section aria-labelledby="session-details-title" className="rounded-2xl border border-slate-800 bg-slate-900/50 p-6">
          <h2 id="session-details-title" className="text-sm font-semibold text-white">
            Session
          </h2>
          <dl className="mt-4 space-y-3 text-sm">
            <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
              <dt className="text-slate-500">API endpoint</dt>
              <dd className="break-all font-mono text-xs text-slate-300">{session?.apiBaseUrl}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-slate-500">Access</dt>
              <dd className={session?.canWrite === true ? "text-amber-200" : "text-slate-200"}>{session?.canWrite === true ? "Key can write" : "Read-only"}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-slate-500">Key storage</dt>
              <dd className="text-slate-200">Memory only</dd>
            </div>
          </dl>
          <p className="mt-4 text-xs leading-5 text-slate-500">
            The API key is never written to localStorage, sessionStorage, cookies or the build. Refreshing the page requires pasting it again.
          </p>
          <button
            type="button"
            onClick={disconnect}
            className="mt-5 cursor-pointer rounded-lg border border-slate-700 px-3.5 py-2 text-sm font-medium text-slate-200 transition hover:border-slate-500 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
          >
            Forget key and disconnect
          </button>
        </section>

        <section aria-labelledby="integrations-title" className="rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/35 p-6">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Not built yet</p>
          <h2 id="integrations-title" className="mt-2 text-sm font-semibold text-white">
            Integration settings
          </h2>
          <p className="mt-2 text-sm leading-6 text-slate-400">
            Webhook endpoints and API key controls will be read from the API here in D-06. Nothing on this screen can mutate the tenant.
          </p>
        </section>
      </div>
    </div>
  );
}
