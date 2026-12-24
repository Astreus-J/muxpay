import type { ReactNode } from "react";

/** The dashboard's brand lockup. */
export function BrandMark(): ReactNode {
  return (
    <span className="inline-flex items-center gap-3">
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-xl border border-emerald-400/30 bg-gradient-to-br from-emerald-400/20 to-sky-400/10 shadow-inner shadow-emerald-300/10"
      >
        <svg
          viewBox="0 0 24 24"
          className="size-5 text-emerald-300"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4 18V6l8 7 8-7v12" />
        </svg>
      </span>
      <span className="flex flex-col leading-none">
        <span className="text-base font-semibold tracking-tight text-white">MuxPay</span>
        <span className="mt-1 text-[11px] font-medium uppercase tracking-[0.18em] text-slate-400">Dashboard</span>
      </span>
    </span>
  );
}
