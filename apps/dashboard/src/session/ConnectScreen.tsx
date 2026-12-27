import { useState, type FormEvent, type ReactNode } from "react";
import { dashboardErrorMessage } from "../api/errors.js";
import { BrandMark } from "../components/BrandMark.js";
import { apiBaseUrlForPage } from "../config.js";
import { useSession } from "./SessionContext.js";

/** The first screen: paste a read-scoped key. It lives in memory for this tab only. */
export function ConnectScreen(): ReactNode {
  const { connect } = useSession();
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const apiBaseUrl = apiBaseUrlForPage(import.meta.env, window.location.origin);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      await connect({ apiKey, baseUrl: apiBaseUrl });
    } catch (cause) {
      setError(dashboardErrorMessage(cause));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="mx-auto grid min-h-screen w-full max-w-6xl items-center gap-12 px-5 py-12 md:px-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
      <section aria-hidden="true" className="hidden lg:block">
        <p className="folio">Payment identification on Stellar</p>
        <p className="mt-4 max-w-md font-serif text-5xl font-semibold leading-[1.08] tracking-tight text-fg">
          Every payment, read back to the customer it was for.
        </p>
        <p className="mt-6 max-w-md text-[15px] leading-7 text-fg-soft">
          One vault, many muxed addresses. This dashboard shows what the indexer read from the chain and how the ledger booked it, with the transaction to prove
          it.
        </p>
        <svg viewBox="0 0 320 120" className="mt-10 w-full max-w-sm text-fg" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M20 12H140M20 60H140M20 108H140" strokeLinecap="square" />
          <path d="M140 12L190 60M140 60H190M140 108L190 60" strokeLinecap="square" />
          <path d="M190 60H300" strokeLinecap="square" strokeWidth="3" className="text-cyan" />
          <text x="20" y="6" className="fill-current font-mono text-[9px]" stroke="none">
            W…A1
          </text>
          <text x="20" y="54" className="fill-current font-mono text-[9px]" stroke="none">
            W…B2
          </text>
          <text x="20" y="102" className="fill-current font-mono text-[9px]" stroke="none">
            W…C3
          </text>
          <text x="236" y="52" className="fill-current font-mono text-[9px]" stroke="none">
            C…vault
          </text>
        </svg>
      </section>

      <section className="sheet border-gold/50 p-7 sm:p-9">
        <BrandMark />

        <h1 className="rule-double mt-9 pb-4 font-serif text-3xl font-semibold tracking-tight text-fg">Connect to your tenant</h1>
        <p className="mt-4 text-sm leading-6 text-fg-soft">
          Paste a read-scoped API key to open the dashboard. It is kept in memory for this tab only, never saved to storage and never included in the build.
        </p>

        <form onSubmit={(event) => void handleSubmit(event)} className="mt-7 space-y-5">
          <div>
            <label htmlFor="api-key" className="folio block !text-fg">
              Read-only API key
            </label>
            <input
              id="api-key"
              name="api-key"
              type="password"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              required
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder="mpk_..."
              aria-describedby={error === null ? "api-key-help" : "api-key-help api-key-error"}
              className="field"
            />
            <p id="api-key-help" className="mt-2 text-xs leading-5 text-fg-faint">
              Stored in memory only. Refreshing the page clears it and asks for the key again.
            </p>
          </div>

          {error === null ? null : (
            <p id="api-key-error" role="alert" className="border-2 border-bad bg-ground px-3.5 py-2.5 text-sm text-bad">
              {error}
            </p>
          )}

          <button type="submit" disabled={submitting} className="btn-primary w-full disabled:cursor-wait">
            {submitting ? "Connecting..." : "Connect"}
          </button>
        </form>

        <div className="mt-7 border-t border-line pt-5 text-xs leading-5 text-fg-faint">
          <p>
            API endpoint <code className="break-all font-mono text-fg-soft">{apiBaseUrl}</code>
          </p>
          <p className="mt-1">Never use a write-scoped or server secret key here.</p>
        </div>
      </section>
    </main>
  );
}
