import type { ReactNode } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useSession } from "../session/SessionContext.js";
import { BrandMark } from "./BrandMark.js";

const NAV_ITEMS: ReadonlyArray<{ readonly to: string; readonly label: string; readonly end?: boolean }> = [
  { to: "/", label: "Overview", end: true },
  { to: "/payments", label: "Payments" },
  { to: "/customers", label: "Customers" },
  { to: "/settings", label: "Settings" },
];

function DisconnectButton(): ReactNode {
  const { disconnect } = useSession();
  return (
    <button type="button" onClick={disconnect} className="btn-line btn-small">
      Disconnect
    </button>
  );
}

/**
 * Shown on every page while a key that can write is connected. Every page but Settings only reads, but a key
 * with `write` or `admin` pasted into a browser can be read by any script on the page.
 */
function WriteKeyWarning(): ReactNode {
  return (
    <div role="alert" className="mb-10 border-2 border-ochre bg-sheet px-5 py-4 text-sm leading-6 text-ink">
      <p className="font-semibold text-ochre">This key can change data.</p>
      <p className="mt-1 text-ink-soft">
        Every page but Settings only reads. With the read, write and admin scopes, Settings can manage webhook endpoints and API keys, but a key like this
        should not be pasted into a browser you do not control. Disconnect and use a read-only key unless you need that.
      </p>
    </div>
  );
}

/** The base shell: a masthead with the name, the sections and the state of the key, then the routed page on paper. */
export function Layout(): ReactNode {
  const { session } = useSession();
  const canWrite = session?.canWrite === true;

  return (
    <div className="flex min-h-screen flex-col">
      <a href="#main-content" className="sr-only z-50 bg-ink px-3 py-2 text-sm font-semibold text-sheet focus:not-sr-only focus:fixed focus:left-4 focus:top-4">
        Skip to content
      </a>

      <header className="border-b border-ink bg-paper/90 backdrop-blur">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-x-8 gap-y-3 px-5 pt-5 md:px-8">
          <BrandMark />
          <div className="flex items-center gap-3">
            {canWrite ? (
              <span className="inline-flex items-center gap-2 border-2 border-ochre px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-ochre">
                Key can write
              </span>
            ) : (
              <span className="inline-flex items-center gap-2 border border-verdigris px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-verdigris">
                Read-only
              </span>
            )}
            <DisconnectButton />
          </div>
          <nav aria-label="Primary" className="-mb-px flex w-full gap-7 overflow-x-auto [scrollbar-width:none]">
            {NAV_ITEMS.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end ?? false}
                className={({ isActive }) =>
                  [
                    "shrink-0 border-b-[3px] pb-2.5 pt-3 text-sm font-medium transition",
                    isActive ? "border-vermilion text-ink" : "border-transparent text-ink-faint hover:border-ink/30 hover:text-ink",
                  ].join(" ")
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="flex-1 px-5 py-10 outline-none md:px-8 md:py-14">
        <div className="mx-auto w-full max-w-6xl">
          {canWrite ? <WriteKeyWarning /> : null}
          <Outlet />
        </div>
      </main>

      <footer className="border-t border-ink/20 px-5 py-6 text-xs text-ink-faint md:px-8">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-baseline justify-between gap-x-8 gap-y-2">
          <p className="flex items-center gap-2 font-medium text-ink-soft">
            <span aria-hidden="true" className={`size-2 ${canWrite ? "bg-ochre" : "bg-verdigris"}`} />
            {canWrite ? "Session can write" : "Read-only session"}
            <span className="font-normal text-ink-faint">
              {canWrite ? "Access through the MuxPay SDK. Only Settings can change data" : "Read-only access through the MuxPay SDK"}
            </span>
          </p>
          <p className="min-w-0 truncate font-mono" title={session?.apiBaseUrl}>
            {session?.apiBaseUrl}
          </p>
          <p>API key held in memory for this tab only · Refresh or disconnect to clear it</p>
        </div>
      </footer>
    </div>
  );
}
