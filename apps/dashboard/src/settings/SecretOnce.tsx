import { useState, type ReactNode } from "react";

interface SecretOnceProps {
  /** What the value is: "Signing secret", "API key". */
  readonly label: string;
  readonly value: string;
  /** What to say beside it, for example how long the old secret keeps working. */
  readonly note?: string | undefined;
  readonly onDone: () => void;
}

/**
 * A secret the API will never show again. It lives only in the state of the page that holds it: nothing here writes it to
 * storage, the address or the log, and "I have saved it" drops it. Nothing else on the page can bring it back.
 */
export function SecretOnce({ label, value, note, onDone }: SecretOnceProps): ReactNode {
  const [copied, setCopied] = useState<"yes" | "no" | "unavailable">("no");

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setCopied("yes");
    } catch {
      setCopied("unavailable");
    }
  }

  return (
    <div role="alert" className="border-2 border-vermilion bg-paper p-4 text-sm">
      <p className="font-serif text-lg font-semibold text-vermilion-deep">{label}: shown once</p>
      <p className="mt-1 text-ink-soft">Copy it now. The API keeps no copy you can read, and this page cannot show it again.</p>
      <code aria-label={label} className="mt-3 block break-all border border-ink bg-ink px-3 py-2.5 font-mono text-xs text-sheet select-all">
        {value}
      </code>
      {note === undefined ? null : <p className="mt-2 text-xs text-ink-soft">{note}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void copy()} className="btn-line btn-small">
          Copy
        </button>
        <button type="button" onClick={onDone} className="btn-ink btn-small">
          I have saved it
        </button>
        <span role="status" className="text-xs text-ink-soft">
          {copied === "yes" ? "Copied." : copied === "unavailable" ? "Could not copy here. Select the text and copy it." : ""}
        </span>
      </div>
    </div>
  );
}
