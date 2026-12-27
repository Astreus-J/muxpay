import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.js";

const KEY = `mpk_0123456789ab_${"a".repeat(64)}`;
const SESSION_KEY_ID = "01890000-0000-7000-8000-0000000000aa";
const OTHER_KEY_ID = "01890000-0000-7000-8000-0000000000ab";
const ENDPOINT_ID = "01890000-0000-7000-8000-0000000000e1";
const NEW_ENDPOINT_ID = "01890000-0000-7000-8000-0000000000e2";
const NEW_KEY_ID = "01890000-0000-7000-8000-0000000000ac";
const ENDPOINT_SECRET = "whsec_" + "S".repeat(43);
const ROTATED_SECRET = "whsec_" + "R".repeat(43);
const MINTED_KEY = `mpk_ffffffffffff_${"b".repeat(64)}`;

interface Call {
  method: string;
  url: string;
  body: unknown;
}

const jsonResponse = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const problem = (status: number, code: string, detail: string): Response => jsonResponse({ type: "about:blank", title: code, status, code, detail }, status);

const endpoint = (id: string, overrides: object = {}) => ({
  id,
  url: "https://hooks.example.com/muxpay",
  events: ["payment.confirmed"],
  status: "active",
  createdAt: "2026-12-20T10:00:00.000Z",
  disabledAt: null,
  ...overrides,
});
const apiKey = (id: string, prefix: string, overrides: object = {}) => ({
  id,
  prefix,
  scopes: ["read"],
  status: "active",
  createdAt: "2026-12-20T10:00:00.000Z",
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
  ...overrides,
});

let calls: Call[];
let endpoints: Record<string, unknown>[];
let keys: Record<string, unknown>[];
let sessionScopes: string[];
let denyManagement: boolean;

/** A small in-memory API: what the settings page reads and changes. Everything else answers an empty page. */
function serve(input: string, init: RequestInit | undefined): Response {
  const method = init?.method ?? "GET";
  const url = new URL(input, "http://api.test");
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
  calls.push({ method, url: `${url.pathname}${url.search}`, body });

  if (url.pathname === "/health/ready")
    return jsonResponse({ status: "ok", checks: {}, indexer: { health: "ok", lagLedgers: 0, lastLedger: 1, latestLedger: 1, reasons: [] } });
  if (url.pathname === "/v1/api-keys/current") return jsonResponse({ id: SESSION_KEY_ID, scopes: sessionScopes });
  const managed = url.pathname.startsWith("/v1/api-keys") || url.pathname.startsWith("/v1/webhook-endpoints");
  if (managed && denyManagement) return problem(403, "forbidden", "Missing scope.");

  if (url.pathname === "/v1/webhook-endpoints" && method === "GET") return jsonResponse({ data: endpoints });
  if (url.pathname === "/v1/webhook-endpoints" && method === "POST") {
    const created = endpoint(NEW_ENDPOINT_ID, { url: (body as { url: string }).url, events: (body as { events: string[] }).events });
    endpoints = [...endpoints, created];
    return jsonResponse({ ...created, secret: ENDPOINT_SECRET }, 201);
  }
  const rotate = /^\/v1\/webhook-endpoints\/([^/]+)\/rotate-secret$/.exec(url.pathname);
  if (rotate !== null && method === "POST") {
    return jsonResponse({ ...endpoints.find((item) => item.id === rotate[1]), secret: ROTATED_SECRET, previousSecretExpiresAt: "2026-12-26T10:00:00.000Z" });
  }
  const disable = /^\/v1\/webhook-endpoints\/([^/]+)$/.exec(url.pathname);
  if (disable !== null && method === "DELETE") {
    endpoints = endpoints.map((item) => (item.id === disable[1] ? { ...item, status: "disabled", disabledAt: "2026-12-25T10:00:00.000Z" } : item));
    return jsonResponse(endpoints.find((item) => item.id === disable[1]));
  }
  if (url.pathname === "/v1/api-keys" && method === "GET") return jsonResponse({ data: keys });
  if (url.pathname === "/v1/api-keys" && method === "POST") {
    const input = body as { scopes: string[]; expiresInDays?: number };
    const created = apiKey(NEW_KEY_ID, "ffffffffffff", {
      scopes: input.scopes,
      expiresAt: input.expiresInDays === undefined ? null : "2027-03-25T10:00:00.000Z",
    });
    keys = [...keys, created];
    return jsonResponse({ ...created, key: MINTED_KEY }, 201);
  }
  const revoke = /^\/v1\/api-keys\/([^/]+)$/.exec(url.pathname);
  if (revoke !== null && method === "DELETE") {
    keys = keys.map((item) => (item.id === revoke[1] ? { ...item, status: "revoked", revokedAt: "2026-12-25T10:00:00.000Z" } : item));
    return jsonResponse(keys.find((item) => item.id === revoke[1]));
  }
  return jsonResponse({ data: [], nextCursor: null });
}

beforeEach(() => {
  calls = [];
  endpoints = [endpoint(ENDPOINT_ID)];
  keys = [apiKey(SESSION_KEY_ID, "0123456789ab", { scopes: ["read", "write", "admin"] }), apiKey(OTHER_KEY_ID, "aaaaaaaaaaaa")];
  sessionScopes = ["read", "write", "admin"];
  denyManagement = false;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => Promise.resolve(serve(String(input), init))),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

async function openSettings(): Promise<void> {
  render(
    <MemoryRouter initialEntries={["/settings"]}>
      <App />
    </MemoryRouter>,
  );
  fireEvent.change(screen.getByLabelText("Read-only API key"), { target: { value: KEY } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await screen.findByRole("heading", { level: 1, name: "Settings" });
}

const managed = (): Call[] => calls.filter((call) => /^\/v1\/(api-keys$|api-keys\/[^c]|webhook-endpoints)/.test(call.url));

describe("settings: a key that cannot manage", () => {
  it.each([
    ["read only", ["read"]],
    ["read and write", ["read", "write"]],
    ["read and admin", ["read", "admin"]],
  ])("%s: says what is missing and asks the API for neither endpoints nor keys", async (_name, scopes) => {
    sessionScopes = scopes;
    await openSettings();

    expect(screen.getByRole("region", { name: "Webhook endpoints and API keys" }).textContent).toContain("read, write and admin");
    expect(screen.queryByRole("region", { name: "Webhook endpoints" })).toBeNull();
    expect(screen.queryByRole("region", { name: "API keys" })).toBeNull();
    expect(managed()).toEqual([]);
  });
});

describe("settings: webhook endpoints", () => {
  it("lists the endpoints with their events and status", async () => {
    await openSettings();
    const list = await screen.findByRole("list", { name: "Webhook endpoints" });
    expect(list.textContent).toContain("https://hooks.example.com/muxpay");
    expect(list.textContent).toContain("payment.confirmed");
    expect(list.textContent).toContain("active");
  });

  it("registers an endpoint, shows the signing secret once, and drops it for good when it is saved", async () => {
    await openSettings();
    await screen.findByRole("list", { name: "Webhook endpoints" });

    fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "https://new.example.com/hook" } });
    fireEvent.click(screen.getByLabelText("payment.reversed"));
    fireEvent.click(screen.getByRole("button", { name: "Add endpoint" }));

    const secret = await screen.findByLabelText("Signing secret");
    expect(secret.textContent).toBe(ENDPOINT_SECRET);
    expect(calls.find((call) => call.method === "POST" && call.url === "/v1/webhook-endpoints")?.body).toEqual({
      url: "https://new.example.com/hook",
      events: ["payment.confirmed", "payment.reversed"],
    });
    // The new endpoint is in the list, and the list never carries the secret.
    await waitFor(() => expect(screen.getByRole("list", { name: "Webhook endpoints" }).textContent).toContain("https://new.example.com/hook"));
    expect(screen.getByRole("list", { name: "Webhook endpoints" }).textContent).not.toContain(ENDPOINT_SECRET);

    fireEvent.click(screen.getByRole("button", { name: "I have saved it" }));
    expect(screen.queryByText(ENDPOINT_SECRET)).toBeNull();
    expect(document.body.textContent).not.toContain(ENDPOINT_SECRET);
  });

  it("does not offer a secret again after leaving the page and coming back", async () => {
    await openSettings();
    await screen.findByRole("list", { name: "Webhook endpoints" });
    fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "https://new.example.com/hook" } });
    fireEvent.click(screen.getByRole("button", { name: "Add endpoint" }));
    await screen.findByLabelText("Signing secret");

    fireEvent.click(screen.getByRole("link", { name: "Payments" }));
    await screen.findByRole("heading", { level: 1, name: "Payments" });
    fireEvent.click(screen.getByRole("link", { name: "Settings" }));
    await screen.findByRole("list", { name: "Webhook endpoints" });

    expect(document.body.textContent).not.toContain(ENDPOINT_SECRET);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("needs an address and at least one event before it sends anything", async () => {
    await openSettings();
    await screen.findByRole("list", { name: "Webhook endpoints" });
    const add = screen.getByRole<HTMLButtonElement>("button", { name: "Add endpoint" });
    expect(add.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "https://new.example.com/hook" } });
    expect(add.disabled).toBe(false);
    fireEvent.click(screen.getByLabelText("payment.confirmed"));
    expect(add.disabled).toBe(true);
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("rotates a secret only after a second click, and shows the new one once with when the old one stops", async () => {
    await openSettings();
    const list = await screen.findByRole("list", { name: "Webhook endpoints" });

    fireEvent.click(within(list).getByRole("button", { name: "Rotate secret" }));
    expect(calls.some((call) => call.url.endsWith("/rotate-secret"))).toBe(false);
    fireEvent.click(within(list).getByRole("button", { name: "Rotate now" }));

    const secret = await screen.findByLabelText("New signing secret");
    expect(secret.textContent).toBe(ROTATED_SECRET);
    expect(within(screen.getByRole("region", { name: "Webhook endpoints" })).getByRole("alert").textContent).toContain("The old secret keeps signing until");
    expect(calls.filter((call) => call.url.endsWith("/rotate-secret"))).toHaveLength(1);
  });

  it("cancels a disable with no call, and disables after the second click", async () => {
    await openSettings();
    const list = await screen.findByRole("list", { name: "Webhook endpoints" });

    fireEvent.click(within(list).getByRole("button", { name: "Disable" }));
    fireEvent.click(within(list).getByRole("button", { name: "Cancel" }));
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);

    fireEvent.click(within(list).getByRole("button", { name: "Disable" }));
    fireEvent.click(within(list).getByRole("button", { name: "Disable now" }));
    await waitFor(() => expect(screen.getByRole("list", { name: "Webhook endpoints" }).textContent).toContain("disabled"));
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.url)).toEqual([`/v1/webhook-endpoints/${ENDPOINT_ID}`]);
    expect(within(screen.getByRole("list", { name: "Webhook endpoints" })).queryByRole("button", { name: "Rotate secret" })).toBeNull();
  });
});

describe("settings: API keys", () => {
  it("lists the keys by prefix, marks the one in use, and never shows a full key", async () => {
    await openSettings();
    const list = await screen.findByRole("list", { name: "API keys" });
    expect(list.textContent).toContain("mpk_0123456789ab_…");
    expect(list.textContent).toContain("mpk_aaaaaaaaaaaa_…");
    expect(list.textContent).toContain("this session");
    expect(list.textContent).toContain("never used");
    expect(document.body.textContent).not.toContain(KEY);
  });

  it("creates a key with the chosen scopes and lifetime, and shows it once", async () => {
    await openSettings();
    await screen.findByRole("list", { name: "API keys" });

    fireEvent.click(screen.getByLabelText(/^write/));
    fireEvent.change(screen.getByLabelText("Lasts"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));

    const key = await screen.findByLabelText("API key");
    expect(key.textContent).toBe(MINTED_KEY);
    expect(calls.find((call) => call.method === "POST" && call.url === "/v1/api-keys")?.body).toEqual({ scopes: ["read", "write"], expiresInDays: 30 });
    await waitFor(() => expect(screen.getByRole("list", { name: "API keys" }).textContent).toContain("mpk_ffffffffffff_…"));
    expect(screen.getByRole("list", { name: "API keys" }).textContent).not.toContain(MINTED_KEY);

    fireEvent.click(screen.getByRole("button", { name: "I have saved it" }));
    expect(document.body.textContent).not.toContain(MINTED_KEY);
  });

  it("leaves the lifetime out for a key with no end, and will not send a key with no scope", async () => {
    await openSettings();
    await screen.findByRole("list", { name: "API keys" });

    fireEvent.change(screen.getByLabelText("Lasts"), { target: { value: "none" } });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    await screen.findByLabelText("API key");
    expect(calls.find((call) => call.method === "POST" && call.url === "/v1/api-keys")?.body).toEqual({ scopes: ["read"] });

    fireEvent.click(screen.getByLabelText(/^read/));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Create key" }).disabled).toBe(true);
  });

  it("will not revoke the key the session uses, and revokes another one after a second click", async () => {
    await openSettings();
    const list = await screen.findByRole("list", { name: "API keys" });
    const rows = within(list).getAllByRole("listitem");
    const own = rows.find((row) => row.textContent?.includes("this session")) as HTMLElement;
    const other = rows.find((row) => row.textContent?.includes("aaaaaaaaaaaa")) as HTMLElement;

    expect(within(own).getByRole<HTMLButtonElement>("button", { name: "Revoke" }).disabled).toBe(true);

    fireEvent.click(within(other).getByRole("button", { name: "Revoke" }));
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    fireEvent.click(within(other).getByRole("button", { name: "Revoke now" }));

    await waitFor(() => expect(screen.getByRole("list", { name: "API keys" }).textContent).toContain("revoked"));
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.url)).toEqual([`/v1/api-keys/${OTHER_KEY_ID}`]);
  });
});

describe("settings: when the API refuses", () => {
  it("says what the key lacks, not that it cannot read", async () => {
    denyManagement = true;
    await openSettings();

    for (const name of ["Webhook endpoints", "API keys"]) {
      const panel = await screen.findByRole("region", { name });
      await waitFor(() => expect(within(panel).getByRole("alert").textContent).toContain("needs the read, write and admin scopes"));
    }
  });

  it("keeps a secret off the address and out of every request but the one that made it", async () => {
    await openSettings();
    await screen.findByRole("list", { name: "Webhook endpoints" });
    fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "https://new.example.com/hook" } });
    fireEvent.click(screen.getByRole("button", { name: "Add endpoint" }));
    await screen.findByLabelText("Signing secret");

    for (const call of calls) {
      expect(call.url).not.toContain(ENDPOINT_SECRET);
      expect(JSON.stringify(call.body ?? null)).not.toContain(ENDPOINT_SECRET);
    }
  });
});
