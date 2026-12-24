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
    <main className="relative flex min-h-screen items-center justify-center px-4 py-12">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-emerald-400/40 to-transparent"
      />

      <section className="w-full max-w-md rounded-2xl border border-slate-800/90 bg-slate-900/80 p-7 shadow-2xl shadow-black/40 backdrop-blur sm:p-8">
        <BrandMark />

        <h1 className="mt-8 text-2xl font-semibold tracking-tight text-white">Connect to your tenant</h1>
        <p className="mt-3 text-sm leading-6 text-slate-400">
          Paste a read-scoped API key to open the dashboard. It is kept in memory for this tab only, never saved to storage and never included in the build.
        </p>

        <form onSubmit={(event) => void handleSubmit(event)} className="mt-7 space-y-5">
          <div>
            <label htmlFor="api-key" className="block text-sm font-medium text-slate-200">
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
              className="mt-2 block w-full rounded-xl border border-slate-700 bg-slate-950/80 px-3.5 py-2.5 font-mono text-sm text-slate-100 placeholder:text-slate-600 focus:border-emerald-400/60 focus:outline-none focus:ring-2 focus:ring-emerald-400/20"
            />
            <p id="api-key-help" className="mt-2 text-xs leading-5 text-slate-500">
              Stored in memory only. Refreshing the page clears it and asks for the key again.
            </p>
          </div>

          {error === null ? null : (
            <p id="api-key-error" role="alert" className="rounded-xl border border-rose-400/20 bg-rose-400/10 px-3.5 py-2.5 text-sm text-rose-200">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full cursor-pointer rounded-xl bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300 disabled:cursor-wait disabled:opacity-70"
          >
            {submitting ? "Connecting..." : "Connect"}
          </button>
        </form>

        <div className="mt-7 border-t border-slate-800 pt-5 text-xs leading-5 text-slate-500">
          <p>
            API endpoint <code className="break-all font-mono text-slate-400">{apiBaseUrl}</code>
          </p>
          <p className="mt-1">Never use a write-scoped or server secret key here.</p>
        </div>
      </section>
    </main>
  );
}
