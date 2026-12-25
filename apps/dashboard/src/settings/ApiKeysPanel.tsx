import type { ApiKey, ApiKeyScope } from "@muxpay/sdk";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { managementErrorMessage } from "../api/errors.js";
import { useApi } from "../session/SessionContext.js";
import { ConfirmButton } from "./ConfirmButton.js";
import { SecretOnce } from "./SecretOnce.js";

const SCOPES: readonly { readonly scope: ApiKeyScope; readonly help: string }[] = [
  { scope: "read", help: "GET requests" },
  { scope: "write", help: "create and change" },
  { scope: "admin", help: "keys, webhook endpoints, assets, vaults" },
];
const LIFETIMES: readonly { readonly days: number | null; readonly label: string }[] = [
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 365, label: "1 year" },
  { days: null, label: "No end" },
];

const STATUS_STYLE: Record<ApiKey["status"], string> = { active: "text-verdigris", revoked: "text-oxblood", expired: "text-ochre" };

/** D-06: list, create and revoke API keys. A new key is shown once, from the answer to the call that made it. */
export function ApiKeysPanel(): ReactNode {
  const api = useApi();
  const [keys, setKeys] = useState<readonly ApiKey[] | null>(null);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [scopes, setScopes] = useState<readonly ApiKeyScope[]>(["read"]);
  const [days, setDays] = useState<number | null>(90);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [list, id] = await Promise.all([api.listApiKeys(), api.currentKeyId()]);
      setKeys(list);
      setCurrentId(id);
      setError(null);
    } catch (cause) {
      setError(managementErrorMessage(cause));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(run: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await run();
      await load();
    } catch (cause) {
      setError(managementErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (scopes.length === 0) return;
    void act(async () => {
      const created = await api.createApiKey({ scopes: [...scopes], ...(days === null ? {} : { expiresInDays: days }) });
      setRevealed(created.key);
    });
  }

  function toggle(scope: ApiKeyScope): void {
    setScopes((current) => (current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope]));
  }

  return (
    <section aria-labelledby="keys-title" className="sheet p-6">
      <h2 id="keys-title" className="border-b border-ink pb-2 font-serif text-xl font-semibold text-ink">
        API keys
      </h2>
      <p className="mt-3 text-xs leading-5 text-ink-faint">
        Keys of this tenant. A key is shown once, when it is created; only a hash is kept. Revoking one stops it at once.
      </p>

      {revealed === null ? null : (
        <div className="mt-4">
          <SecretOnce label="API key" value={revealed} onDone={() => setRevealed(null)} />
        </div>
      )}
      {error === null ? null : (
        <p role="alert" className="mt-4 border-2 border-oxblood bg-paper p-3 text-sm text-oxblood">
          {error}
        </p>
      )}

      {keys === null ? (
        error === null ? (
          <p className="mt-4 text-sm text-ink-faint">Loading keys…</p>
        ) : null
      ) : (
        <ul aria-label="API keys" className="mt-4 divide-y divide-rule border-y border-ink/30">
          {keys.map((key) => (
            <li key={key.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3.5 text-sm">
              <div className="min-w-0 flex-1">
                <p className="font-mono text-ink">
                  mpk_{key.prefix}_…{" "}
                  {key.id === currentId ? (
                    <span className="ml-2 font-sans text-[11px] font-semibold uppercase tracking-[0.12em] text-vermilion-deep">this session</span>
                  ) : null}
                </p>
                <p className="mt-1 text-xs text-ink-faint">
                  {key.scopes.join(", ")} · created {new Date(key.createdAt).toLocaleDateString()} ·{" "}
                  {key.expiresAt === null ? "no end" : `ends ${new Date(key.expiresAt).toLocaleDateString()}`} ·{" "}
                  {key.lastUsedAt === null ? "never used" : `used ${new Date(key.lastUsedAt).toLocaleString()}`}
                </p>
              </div>
              <span className={`text-[11px] font-semibold uppercase tracking-[0.12em] ${STATUS_STYLE[key.status]}`}>{key.status}</span>
              {key.status === "revoked" ? null : (
                <ConfirmButton
                  label="Revoke"
                  confirmLabel="Revoke now"
                  danger
                  disabled={busy || key.id === currentId}
                  {...(key.id === currentId ? { title: "The key this session uses cannot revoke itself. Use another admin key." } : {})}
                  onConfirm={() => void act(async () => void (await api.revokeApiKey(key.id)))}
                />
              )}
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={submit} aria-label="Create an API key" className="mt-6 space-y-3">
        <fieldset>
          <legend className="folio !text-ink">Scopes</legend>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            {SCOPES.map(({ scope, help }) => (
              <label key={scope} className="flex items-center gap-2 text-xs text-ink-soft">
                <input type="checkbox" checked={scopes.includes(scope)} onChange={() => toggle(scope)} className="size-4 accent-vermilion" />
                {scope} <span className="text-ink-faint">({help})</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="folio block !text-ink">
          Lasts
          <select
            value={days === null ? "none" : String(days)}
            onChange={(event) => setDays(event.target.value === "none" ? null : Number(event.target.value))}
            className="field !w-auto !font-sans"
          >
            {LIFETIMES.map((option) => (
              <option key={option.label} value={option.days === null ? "none" : String(option.days)}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={busy || scopes.length === 0} className="btn-ink">
          Create key
        </button>
      </form>
    </section>
  );
}
