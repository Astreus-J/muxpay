import { useState, type ReactNode } from "react";

interface ConfirmButtonProps {
  readonly label: string;
  /** What the second step says it will do, for the person who is about to click. */
  readonly confirmLabel: string;
  readonly onConfirm: () => void;
  readonly disabled?: boolean;
  readonly title?: string;
  readonly danger?: boolean;
}

const BASE =
  "cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300 disabled:cursor-not-allowed disabled:opacity-40";

/** A button that needs a second click to act: what it does cannot be undone from this page. */
export function ConfirmButton({ label, confirmLabel, onConfirm, disabled = false, title, danger = false }: ConfirmButtonProps): ReactNode {
  const [asking, setAsking] = useState(false);

  if (!asking) {
    return (
      <button
        type="button"
        disabled={disabled}
        title={title}
        onClick={() => setAsking(true)}
        className={`${BASE} border-slate-700 text-slate-200 hover:border-slate-500 hover:bg-slate-800`}
      >
        {label}
      </button>
    );
  }
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
        className={`${BASE} ${danger ? "border-rose-400/50 bg-rose-400/10 text-rose-100 hover:bg-rose-400/20" : "border-amber-400/50 bg-amber-400/10 text-amber-100 hover:bg-amber-400/20"}`}
      >
        {confirmLabel}
      </button>
      <button type="button" onClick={() => setAsking(false)} className={`${BASE} border-slate-700 text-slate-300 hover:bg-slate-800`}>
        Cancel
      </button>
    </span>
  );
}
