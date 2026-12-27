import type { WebhookEndpoint } from "@muxpay/sdk";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { managementErrorMessage } from "../api/errors.js";
import { shortId } from "../payments/format.js";
import { useApi } from "../session/SessionContext.js";
import { ConfirmButton } from "./ConfirmButton.js";
import { SecretOnce } from "./SecretOnce.js";

type EventType = WebhookEndpoint["events"][number];

/**
 * The events an endpoint can ask for. The `satisfies` and the `never` below fail the build when the API gains or loses an
 * event type, so the form cannot offer one the API refuses or hide one it accepts.
 */
const EVENT_TYPES = ["payment.confirmed", "payment.unattributed", "payment.reversed", "reconciliation.mismatch"] as const satisfies readonly EventType[];
const NO_EVENT_MISSING: Exclude<EventType, (typeof EVENT_TYPES)[number]> extends never ? true : never = true;
void NO_EVENT_MISSING;

interface Revealed {
  readonly label: string;
  readonly value: string;
  readonly note?: string | undefined;
}

/** D-06: register, rotate and disable webhook endpoints. Secrets are shown once, from the answer to the call that made them. */
export function WebhookEndpointsPanel(): ReactNode {
  const api = useApi();
  const [endpoints, setEndpoints] = useState<readonly WebhookEndpoint[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<readonly EventType[]>(["payment.confirmed"]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      setEndpoints(await api.listWebhookEndpoints());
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
    if (url.trim() === "" || events.length === 0) return;
    void act(async () => {
      const created = await api.createWebhookEndpoint({ url: url.trim(), events: [...events] });
      setRevealed({ label: "Signing secret", value: created.secret, note: `For ${created.url}. Verify each delivery with it.` });
      setUrl("");
    });
  }

  function toggle(type: EventType): void {
    setEvents((current) => (current.includes(type) ? current.filter((item) => item !== type) : [...current, type]));
  }

  return (
    <section aria-labelledby="webhooks-title" className="sheet p-6">
      <h2 id="webhooks-title" className="border-b border-ink pb-2 font-serif text-xl font-semibold text-ink">
        Webhook endpoints
      </h2>
      <p className="mt-3 text-xs leading-5 text-ink-faint">Where MuxPay sends payment events. Each endpoint has its own signing secret, shown once.</p>

      {revealed === null ? null : (
        <div className="mt-4">
          <SecretOnce label={revealed.label} value={revealed.value} note={revealed.note} onDone={() => setRevealed(null)} />
        </div>
      )}
      {error === null ? null : (
        <p role="alert" className="mt-4 border-2 border-oxblood bg-paper p-3 text-sm text-oxblood">
          {error}
        </p>
      )}

      {endpoints === null ? (
        error === null ? (
          <p className="mt-4 text-sm text-ink-faint">Loading endpoints…</p>
        ) : null
      ) : endpoints.length === 0 ? (
        <p className="mt-4 text-sm text-ink-soft">No endpoints yet.</p>
      ) : (
        <ul aria-label="Webhook endpoints" className="mt-4 divide-y divide-rule border-y border-ink/30">
          {endpoints.map((endpoint) => (
            <li key={endpoint.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3.5 text-sm">
              <div className="min-w-0 flex-1">
                <p className="break-all font-mono text-ink">{endpoint.url}</p>
                <p className="mt-1 text-xs text-ink-faint">
                  {endpoint.events.join(", ")} · <span className="font-mono">{shortId(endpoint.id)}</span> · created{" "}
                  {new Date(endpoint.createdAt).toLocaleDateString()}
                </p>
              </div>
              <span className={`text-[11px] font-semibold uppercase tracking-[0.12em] ${endpoint.status === "active" ? "text-verdigris" : "text-ink-faint"}`}>
                {endpoint.status}
              </span>
              {endpoint.status === "active" ? (
                <span className="flex items-center gap-2">
                  <ConfirmButton
                    label="Rotate secret"
                    confirmLabel="Rotate now"
                    disabled={busy}
                    onConfirm={() =>
                      void act(async () => {
                        const rotated = await api.rotateWebhookEndpointSecret(endpoint.id);
                        setRevealed({
                          label: "New signing secret",
                          value: rotated.secret,
                          note:
                            rotated.previousSecretExpiresAt === null
                              ? "The old secret stopped signing at once."
                              : `The old secret keeps signing until ${new Date(rotated.previousSecretExpiresAt).toLocaleString()}.`,
                        });
                      })
                    }
                  />
                  <ConfirmButton
                    label="Disable"
                    confirmLabel="Disable now"
                    danger
                    disabled={busy}
                    onConfirm={() => void act(async () => void (await api.disableWebhookEndpoint(endpoint.id)))}
                  />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={submit} aria-label="Add a webhook endpoint" className="mt-6 space-y-3">
        <label className="folio block !text-ink">
          Endpoint URL
          <input
            type="url"
            required
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://example.com/muxpay/webhooks"
            autoComplete="off"
            className="field"
          />
        </label>
        <fieldset>
          <legend className="folio !text-ink">Events</legend>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            {EVENT_TYPES.map((type) => (
              <label key={type} className="flex items-center gap-2 text-xs text-ink-soft">
                <input type="checkbox" checked={events.includes(type)} onChange={() => toggle(type)} className="size-4 accent-vermilion" />
                {type}
              </label>
            ))}
          </div>
        </fieldset>
        <button type="submit" disabled={busy || url.trim() === "" || events.length === 0} className="btn-ink">
          Add endpoint
        </button>
      </form>
    </section>
  );
}
