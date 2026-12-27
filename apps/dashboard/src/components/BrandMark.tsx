import type { ReactNode } from "react";

/**
 * Our mark: three addresses that end in one vault. The strokes come from the top (the muxed addresses), meet, and
 * continue as one line down (the contract). The middle stroke is the one in colour: the payment that was just read.
 */
export function BrandGlyph({ className = "size-9" }: { readonly className?: string }): ReactNode {
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" className={`${className} shrink-0`}>
      <rect x="0.5" y="0.5" width="31" height="31" className="fill-panel stroke-line" />
      <g fill="none" strokeWidth="2.4" strokeLinecap="square" className="stroke-fg">
        <path d="M7 6l9 11M25 6l-9 11M16 17v9" />
      </g>
      <path d="M16 6v11" fill="none" strokeWidth="2.4" strokeLinecap="square" className="stroke-cyan" />
    </svg>
  );
}

/** The dashboard's brand lockup: the mark and the name in the serif, with the product's plain-language line under it. */
export function BrandMark(): ReactNode {
  return (
    <span className="inline-flex items-center gap-3">
      <BrandGlyph />
      <span className="flex flex-col leading-none">
        <span className="font-serif text-xl font-semibold tracking-tight text-fg">MuxPay</span>
        <span className="folio mt-1.5 !text-[10px]">Dashboard</span>
      </span>
    </span>
  );
}
