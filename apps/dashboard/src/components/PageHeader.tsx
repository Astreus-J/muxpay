import type { ReactNode } from "react";

interface PageHeaderProps {
  readonly eyebrow?: string;
  readonly title: string;
  readonly description: string;
}

/** The top of every routed page: one clear title and a short explanation of what lives here. */
export function PageHeader({ eyebrow, title, description }: PageHeaderProps): ReactNode {
  return (
    <header className="mb-8 max-w-3xl">
      {eyebrow === undefined ? null : <p className="mb-2 text-xs font-semibold uppercase tracking-[0.18em] text-emerald-300/80">{eyebrow}</p>}
      <h1 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">{title}</h1>
      <p className="mt-3 text-sm leading-6 text-slate-400 sm:text-base">{description}</p>
    </header>
  );
}
