import { MuxPay, MuxPayError, type FetchLike } from "@muxpay/sdk";
import type {
  ApiKeyScope,
  AssetPage,
  CurrentApiKey,
  CustomerPage,
  ListCustomersQuery,
  ListPaymentsQuery,
  PaymentPage,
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

  listPayments(query: ListPaymentsQuery = {}): Promise<PaymentPage> {
    return this.#client.http.request<PaymentPage>({ method: "GET", path: "/payments", query: { ...query } });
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
}

export function keyAccess(scopes: readonly ApiKeyScope[]): KeyAccess {
  return { scopes: [...scopes], canWrite: scopes.some((scope) => scope !== "read") };
}

export function createDashboardApi(options: DashboardApiOptions): DashboardApi {
  return new DashboardApi(options);
}
