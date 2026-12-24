import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { PageHeader } from "../components/PageHeader.js";

export function NotFoundPage(): ReactNode {
  return (
    <div>
      <PageHeader eyebrow="404" title="Page not found" description="That route does not exist in the dashboard." />
      <Link
        to="/"
        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-400 px-3.5 py-2 text-sm font-semibold text-slate-950 transition hover:bg-emerald-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
      >
        <span aria-hidden="true">←</span>
        Back to overview
      </Link>
    </div>
  );
}
