import type { ReactNode } from "react";

interface PageHeaderProps {
  readonly eyebrow?: string;
  readonly title: string;
  readonly description: string;
}

/** The top of every routed page: the title in the serif, a line on what lives here, closed by the ledger's double rule. */
export function PageHeader({ eyebrow, title, description }: PageHeaderProps): ReactNode {
  return (
    <header className="rule-double mb-10 max-w-none pb-6">
      {eyebrow === undefined ? null : <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.2em] text-vermilion-deep">{eyebrow}</p>}
      <h1 className="font-serif text-4xl font-semibold leading-tight tracking-tight text-ink sm:text-5xl">{title}</h1>
      <p className="mt-3 max-w-2xl text-[15px] leading-7 text-ink-soft">{description}</p>
    </header>
  );
}
