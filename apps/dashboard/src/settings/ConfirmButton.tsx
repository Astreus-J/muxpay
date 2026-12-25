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

/** A button that needs a second click to act: what it does cannot be undone from this page. */
export function ConfirmButton({ label, confirmLabel, onConfirm, disabled = false, title, danger = false }: ConfirmButtonProps): ReactNode {
  const [asking, setAsking] = useState(false);

  if (!asking) {
    return (
      <button type="button" disabled={disabled} title={title} onClick={() => setAsking(true)} className="btn-line btn-small">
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
        className={`btn btn-small text-sheet ${danger ? "border-oxblood bg-oxblood hover:bg-ink" : "border-ochre bg-ochre hover:bg-ink"}`}
      >
        {confirmLabel}
      </button>
      <button type="button" onClick={() => setAsking(false)} className="btn-line btn-small">
        Cancel
      </button>
    </span>
  );
}
