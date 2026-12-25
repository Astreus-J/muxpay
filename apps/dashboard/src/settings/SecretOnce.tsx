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
    <div role="alert" className="rounded-2xl border border-emerald-400/30 bg-emerald-400/10 p-4 text-sm">
      <p className="font-semibold text-emerald-100">{label}: shown once</p>
      <p className="mt-1 text-emerald-100/80">Copy it now. The API keeps no copy you can read, and this page cannot show it again.</p>
      <code
        aria-label={label}
        className="mt-3 block break-all rounded-lg border border-emerald-400/20 bg-slate-950/70 px-3 py-2 font-mono text-xs text-emerald-50 select-all"
      >
        {value}
      </code>
      {note === undefined ? null : <p className="mt-2 text-xs text-emerald-100/80">{note}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void copy()}
          className="cursor-pointer rounded-lg border border-emerald-300/40 px-3 py-1.5 text-xs font-medium text-emerald-50 hover:bg-emerald-300/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
        >
          Copy
        </button>
        <button
          type="button"
          onClick={onDone}
          className="cursor-pointer rounded-lg bg-emerald-300 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-100"
        >
          I have saved it
        </button>
        <span role="status" className="text-xs text-emerald-100/80">
          {copied === "yes" ? "Copied." : copied === "unavailable" ? "Could not copy here. Select the text and copy it." : ""}
        </span>
      </div>
    </div>
  );
}
