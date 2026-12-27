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

      <div className="grid gap-8 lg:grid-cols-2">
        <section aria-labelledby="session-details-title" className="sheet p-6">
          <h2 id="session-details-title" className="border-b border-gold/50 pb-2 font-serif text-xl font-semibold text-fg">
            Session
          </h2>
          <dl className="mt-2 divide-y divide-line text-sm">
            <div className="flex flex-col gap-1 py-3 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
              <dt className="folio">API endpoint</dt>
              <dd className="break-all font-mono text-xs text-fg">{session?.apiBaseUrl}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 py-3">
              <dt className="folio">Access</dt>
              <dd className={session?.canWrite === true ? "font-semibold text-warn" : "font-semibold text-ok"}>
                {session?.canWrite === true ? "Key can write" : "Read-only"}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 py-3">
              <dt className="folio">Key storage</dt>
              <dd className="text-fg">Memory only</dd>
            </div>
          </dl>
          <p className="mt-2 text-xs leading-5 text-fg-faint">
            The API key is never written to localStorage, sessionStorage, cookies or the build. Refreshing the page requires pasting it again.
          </p>
          <button type="button" onClick={disconnect} className="btn-line mt-5">
            Forget key and disconnect
          </button>
        </section>

        {session?.canManage === true ? null : (
          <section aria-labelledby="integrations-title" className="border border-dashed border-fg/40 p-6">
            <h2 id="integrations-title" className="border-b border-fg/40 pb-2 font-serif text-xl font-semibold text-fg">
              Webhook endpoints and API keys
            </h2>
            <p className="mt-3 text-sm leading-6 text-fg-soft">
              Managing them needs a key with the read, write and admin scopes. This key does not have them, so nothing here can change the tenant. Disconnect
              and connect with such a key to manage them, preferably from a browser you control.
            </p>
          </section>
        )}
      </div>

      {session?.canManage === true ? (
        <div className="mt-8 grid gap-8 xl:grid-cols-2">
          <WebhookEndpointsPanel />
          <ApiKeysPanel />
        </div>
      ) : null}
    </div>
  );
}
