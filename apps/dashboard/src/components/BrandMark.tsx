import type { ReactNode } from "react";

/** Our logo: a lattice of glass cubes joined by bars, drawn in light on a transparent ground. It is a picture, so the page's text carries the name. */
export function BrandGlyph({ className = "size-10" }: { readonly className?: string }): ReactNode {
  return <img src="/logo-128.png" width={128} height={128} alt="" aria-hidden="true" draggable={false} className={`${className} shrink-0 object-contain`} />;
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
