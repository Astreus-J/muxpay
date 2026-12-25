import type { ReactNode } from "react";
import { PageHeader } from "../components/PageHeader.js";
import { useSession } from "../session/SessionContext.js";
import { ApiKeysPanel } from "../settings/ApiKeysPanel.js";
import { WebhookEndpointsPanel } from "../settings/WebhookEndpointsPanel.js";

/** The session, and with a key that has read, write and admin, the webhook endpoints and API keys of the tenant (D-06). */
export function SettingsPage(): ReactNode {
  const { session, disconnect } = useSession();

  return (
    <div>
      <PageHeader
        eyebrow="Settings"
        title="Settings"
        description="The current session and, with a key that has the read, write and admin scopes, the tenant's webhook endpoints and API keys."
      />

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

        {session?.canManage === true ? null : (
          <section aria-labelledby="integrations-title" className="rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/35 p-6">
            <h2 id="integrations-title" className="text-sm font-semibold text-white">
              Webhook endpoints and API keys
            </h2>
            <p className="mt-2 text-sm leading-6 text-slate-400">
              Managing them needs a key with the read, write and admin scopes. This key does not have them, so nothing here can change the tenant. Disconnect
              and connect with such a key to manage them, preferably from a browser you control.
            </p>
          </section>
        )}
      </div>

      {session?.canManage === true ? (
        <div className="mt-6 grid gap-6 xl:grid-cols-2">
          <WebhookEndpointsPanel />
          <ApiKeysPanel />
        </div>
      ) : null}
    </div>
  );
}
