import {
  MuxPay,
  MuxPayError,
  type ApiKey,
  type CreateApiKeyInput,
  type CreatedApiKey,
  type CreatedWebhookEndpoint,
  type CreateWebhookEndpointInput,
  type FetchLike,
  type RotatedWebhookEndpoint,
  type WebhookEndpoint,
} from "@muxpay/sdk";
import type {
  ApiKeyScope,
  AssetPage,
  CurrentApiKey,
  Customer,
  CustomerBalances,
  CustomerPage,
  Destination,
  ListCustomersQuery,
  ListPaymentsQuery,
  Payment,
  PaymentPage,
  PaymentPostings,
  ReadyHealth,
  VaultPage,
} from "./types.js";

export interface DashboardApiOptions {
  readonly apiKey: string;
  readonly baseUrl: string;
  /** Replaces the global fetch; used by tests. */
  readonly fetch?: FetchLike | undefined;
}

/**
 * Read-only API client for the dashboard, built on the SDK's `MuxPay` client (K-02) so auth,
 * timeouts, retries and typed errors are the same as every other SDK consumer. The API key is
 * pasted by the operator at runtime and never bundled. `dangerouslyAllowBrowser` is set only
 * for this read-only browser surface; server secrets must never reach a browser bundle.
 */
export class DashboardApi {
  readonly baseUrl: string;
  readonly #client: MuxPay;
  readonly #fetch: FetchLike;

  constructor(options: DashboardApiOptions) {
    this.baseUrl = options.baseUrl;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#client = new MuxPay({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      dangerouslyAllowBrowser: true,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  }

  /**
   * One read that proves the pasted key works and the API is reachable, and tells what the key may do.
   * The route needs the `read` scope like every GET, so a key without it fails here with a PermissionError.
   */
  async verifyReadAccess(): Promise<KeyAccess> {
    const key = await this.#client.http.request<CurrentApiKey>({ method: "GET", path: "/api-keys/current" });
    if (!Array.isArray(key.scopes)) throw new MuxPayError("The API did not say what this key may do.");
    return keyAccess(key.scopes);
  }

  listCustomers(query: ListCustomersQuery = {}): Promise<CustomerPage> {
    return this.#client.http.request<CustomerPage>({ method: "GET", path: "/customers", query: { ...query } });
  }

  getCustomer(id: string): Promise<Customer> {
    return this.#client.customers.get(id);
  }

  /** What the customer holds per asset, as the API reads it from the ledger: shown as it comes, never recomputed. */
  getCustomerBalances(id: string): Promise<CustomerBalances> {
    return this.#client.http.request<CustomerBalances>({ method: "GET", path: `/customers/${encodeURIComponent(id)}/balances` });
  }

  /** Every destination of the customer, through the SDK's paginated list. */
  async listCustomerDestinations(customerId: string): Promise<Destination[]> {
    const destinations: Destination[] = [];
    for await (const destination of this.#client.destinations.list({ customerId, limit: 100 })) destinations.push(destination);
    return destinations;
  }

  /**
   * The customer's newest payments, newest first, and how many there are. The API lists them oldest first, so every page
   * is read and only the newest `keep` are held.
   */
  async listCustomerPayments(customerId: string, keep = 200): Promise<{ payments: Payment[]; total: number }> {
    let newest: Payment[] = [];
    let total = 0;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.listPayments({ customerId, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
      total += page.data.length;
      newest = [...newest, ...page.data].slice(-keep);
      if (page.nextCursor === null) return { payments: newest.reverse(), total };
      cursor = page.nextCursor;
    }
  }

  /** One payment with its chain evidence. */
  getPayment(id: string): Promise<Payment> {
    return this.#client.payments.get(id);
  }

  /** The ledger journals that book the payment, exactly as the API returns them. */
  getPaymentPostings(id: string): Promise<PaymentPostings> {
    return this.#client.payments.postings(id);
  }

  listPayments(query: ListPaymentsQuery = {}): Promise<PaymentPage> {
    return this.#client.http.request<PaymentPage>({ method: "GET", path: "/payments", query: { ...query } });
  }

  /** Webhook endpoints of the tenant, oldest first. Needs `read` and `admin`. */
  async listWebhookEndpoints(): Promise<WebhookEndpoint[]> {
    return (await this.#client.webhookEndpoints.list()).data;
  }

  /** Registers an endpoint; the signing secret is in the answer, once. Needs `write` and `admin`. */
  createWebhookEndpoint(input: CreateWebhookEndpointInput): Promise<CreatedWebhookEndpoint> {
    return this.#client.webhookEndpoints.create(input);
  }

  /** A new signing secret, once; the old one keeps signing for the overlap window. */
  rotateWebhookEndpointSecret(id: string): Promise<RotatedWebhookEndpoint> {
    return this.#client.webhookEndpoints.rotateSecret(id);
  }

  disableWebhookEndpoint(id: string): Promise<WebhookEndpoint> {
    return this.#client.webhookEndpoints.disable(id);
  }

  /** The tenant's API keys, never a secret. Needs `read` and `admin`. */
  async listApiKeys(): Promise<ApiKey[]> {
    return (await this.#client.apiKeys.list()).data;
  }

  /** Creates a key; the key itself is in the answer, once. Needs `write` and `admin`. */
  createApiKey(input: CreateApiKeyInput): Promise<CreatedApiKey> {
    return this.#client.apiKeys.create(input);
  }

  revokeApiKey(id: string): Promise<ApiKey> {
    return this.#client.apiKeys.revoke(id);
  }

  /** The id of the key this session uses, so the page can tell it from the others. */
  async currentKeyId(): Promise<string> {
    return (await this.#client.apiKeys.current()).id;
  }

  /** The registered assets, for the code and decimals of each payment's amount. */
  listAssets(): Promise<AssetPage> {
    return this.#client.http.request<AssetPage>({ method: "GET", path: "/assets", query: { limit: 100 } });
  }

  /** The tenant's vaults, for the network each payment's explorer link points at. */
  listVaults(): Promise<VaultPage> {
    return this.#client.http.request<VaultPage>({ method: "GET", path: "/vaults", query: { limit: 100 } });
  }

  /**
   * `GET /health/ready`: public and unversioned, so it is read without the key. A 503 carries the same
   * body (a probe failed), so both are read; anything else is an error.
   */
  async readHealth(): Promise<ReadyHealth> {
    const response = await this.#fetch(`${this.baseUrl.replace(/\/+$/, "")}/health/ready`, { method: "GET", headers: { Accept: "application/json" } });
    if (response.status !== 200 && response.status !== 503) throw new MuxPayError(`The health probe answered with status ${response.status}.`);
    return (await response.json()) as ReadyHealth;
  }
}

/** What the pasted key may do. The dashboard only reads, so any other scope is worth a warning. */
export interface KeyAccess {
  readonly scopes: readonly ApiKeyScope[];
  /** True when the key can change data (`write`) or reach operator routes (`admin`). */
  readonly canWrite: boolean;
  /** True when the key has `read`, `write` and `admin`: what the Settings page needs to manage webhook endpoints and keys. */
  readonly canManage: boolean;
}

export function keyAccess(scopes: readonly ApiKeyScope[]): KeyAccess {
  return {
    scopes: [...scopes],
    canWrite: scopes.some((scope) => scope !== "read"),
    canManage: ["read", "write", "admin"].every((scope) => scopes.includes(scope as ApiKeyScope)),
  };
}

export function createDashboardApi(options: DashboardApiOptions): DashboardApi {
  return new DashboardApi(options);
}
