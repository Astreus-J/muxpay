import type { ReactNode } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useSession } from "../session/SessionContext.js";
import { BrandMark } from "./BrandMark.js";

type NavIconName = "overview" | "payments" | "customers" | "settings";

const NAV_ITEMS: ReadonlyArray<{ readonly to: string; readonly label: string; readonly icon: NavIconName; readonly end?: boolean }> = [
  { to: "/", label: "Overview", icon: "overview", end: true },
  { to: "/payments", label: "Payments", icon: "payments" },
  { to: "/customers", label: "Customers", icon: "customers" },
  { to: "/settings", label: "Settings", icon: "settings" },
];

function NavIcon({ name }: { readonly name: NavIconName }): ReactNode {
  const paths: Record<NavIconName, ReactNode> = {
    overview: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </>
    ),
    payments: (
      <>
        <path d="M4 8h15" />
        <path d="m15 4 4 4-4 4" />
        <path d="M20 16H5" />
        <path d="m9 12-4 4 4 4" />
      </>
    ),
    customers: (
      <>
        <circle cx="9" cy="8" r="3.25" />
        <path d="M3.5 20c.4-3.4 2.3-5.25 5.5-5.25s5.1 1.85 5.5 5.25" />
        <path d="M16 5.5a3 3 0 0 1 0 5.75" />
        <path d="M17 14.9c2.1.4 3.2 2.1 3.5 5.1" />
      </>
    ),
    settings: (
      <>
        <path d="M4 7h10" />
        <path d="M18 7h2" />
        <circle cx="16" cy="7" r="2" />
        <path d="M4 17h2" />
        <path d="M10 17h10" />
        <circle cx="8" cy="17" r="2" />
      </>
    ),
  };

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="size-4 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  );
}

function DisconnectButton({ className }: { readonly className: string }): ReactNode {
  const { disconnect } = useSession();
  return (
    <button
      type="button"
      onClick={disconnect}
      className={`${className} cursor-pointer rounded-lg border border-slate-700/80 px-3 py-2 text-xs font-medium text-slate-300 transition hover:border-slate-500 hover:bg-slate-800 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300`}
    >
      Disconnect
    </button>
  );
}

/**
 * Shown on every page while a key that can write is connected. The dashboard never writes, but a key
 * with `write` or `admin` pasted into a browser can be read by any script on the page.
 */
function WriteKeyWarning(): ReactNode {
  return (
    <div role="alert" className="mb-8 rounded-xl border border-amber-400/30 bg-amber-400/10 px-4 py-3 text-sm leading-6 text-amber-100">
      <p className="font-semibold">This key can change data.</p>
      <p className="mt-1 text-amber-100/80">
        Every page but Settings only reads. With the read, write and admin scopes, Settings can manage webhook endpoints and API keys, but a key like this
        should not be pasted into a browser you do not control. Disconnect and use a read-only key unless you need that.
      </p>
    </div>
  );
}

/** The base shell: navigation, read-only status and the routed content. */
export function Layout(): ReactNode {
  const { session } = useSession();

  return (
    <div className="min-h-screen md:flex">
      <a
        href="#main-content"
        className="sr-only z-50 rounded-lg bg-emerald-300 px-3 py-2 text-sm font-semibold text-slate-950 focus:not-sr-only focus:fixed focus:left-4 focus:top-4"
      >
        Skip to content
      </a>

      <aside className="border-b border-slate-800/80 bg-slate-900/60 backdrop-blur md:sticky md:top-0 md:flex md:h-screen md:w-64 md:shrink-0 md:flex-col md:border-b-0 md:border-r">
        <div className="flex items-center justify-between gap-4 px-5 py-5">
          <BrandMark />
        </div>

        <nav aria-label="Primary" className="flex gap-1 overflow-x-auto px-3 pb-3 md:flex-col md:overflow-visible md:px-3 md:pb-0">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end ?? false}
              className={({ isActive }) =>
                [
                  "flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300",
                  isActive
                    ? "bg-emerald-400/10 text-emerald-200 ring-1 ring-inset ring-emerald-400/20"
                    : "text-slate-400 hover:bg-slate-800/70 hover:text-slate-100",
                ].join(" ")
              }
            >
              <NavIcon name={item.icon} />
              {item.label}
            </NavLink>
          ))}
        </nav>

        <div className="mt-auto hidden border-t border-slate-800/80 p-4 md:block">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-300">
            <span aria-hidden="true" className={`size-1.5 rounded-full ${session?.canWrite === true ? "bg-amber-400" : "bg-emerald-400"}`} />
            {session?.canWrite === true ? "Session can write" : "Read-only session"}
          </div>
          <p className="mt-2 truncate font-mono text-[11px] text-slate-500" title={session?.apiBaseUrl}>
            {session?.apiBaseUrl}
          </p>
          <DisconnectButton className="mt-4 w-full" />
        </div>
      </aside>

      <div className="flex min-h-screen min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between gap-4 border-b border-slate-800/80 bg-slate-950/40 px-5 py-3 backdrop-blur md:px-8">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-500">Tenant view</p>
            <p className="mt-0.5 text-sm text-slate-300">
              {session?.canWrite === true ? "Access through the MuxPay SDK. Only Settings can change data" : "Read-only access through the MuxPay SDK"}
            </p>
          </div>
          <div className="flex items-center gap-3">
            {session?.canWrite === true ? (
              <span className="hidden items-center gap-1.5 rounded-full border border-amber-400/30 bg-amber-400/10 px-2.5 py-1 text-[11px] font-medium text-amber-200 sm:inline-flex">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-400" />
                Key can write
              </span>
            ) : (
              <span className="hidden items-center gap-1.5 rounded-full border border-emerald-400/20 bg-emerald-400/10 px-2.5 py-1 text-[11px] font-medium text-emerald-200 sm:inline-flex">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-emerald-400" />
                Read-only
              </span>
            )}
            <DisconnectButton className="md:hidden" />
          </div>
        </header>

        <main id="main-content" tabIndex={-1} className="flex-1 px-5 py-8 outline-none md:px-8 md:py-10">
          <div className="mx-auto w-full max-w-5xl">
            {session?.canWrite === true ? <WriteKeyWarning /> : null}
            <Outlet />
          </div>
        </main>

        <footer className="border-t border-slate-900 px-5 py-4 text-xs text-slate-600 md:px-8">
          API key held in memory for this tab only · Refresh or disconnect to clear it
        </footer>
      </div>
    </div>
  );
}
