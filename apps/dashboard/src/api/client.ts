import { MuxPay, type FetchLike } from "@muxpay/sdk";
import type { CustomerPage, ListCustomersQuery, ListPaymentsQuery, PaymentPage } from "./types.js";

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

  constructor(options: DashboardApiOptions) {
    this.baseUrl = options.baseUrl;
    this.#client = new MuxPay({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      dangerouslyAllowBrowser: true,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  }

  /** A small read that proves the pasted key works and the API is reachable. */
  async verifyReadAccess(): Promise<void> {
    await this.#client.http.request<CustomerPage>({ method: "GET", path: "/customers", query: { limit: 1 } });
  }

  listCustomers(query: ListCustomersQuery = {}): Promise<CustomerPage> {
    return this.#client.http.request<CustomerPage>({ method: "GET", path: "/customers", query: { ...query } });
  }

  listPayments(query: ListPaymentsQuery = {}): Promise<PaymentPage> {
    return this.#client.http.request<PaymentPage>({ method: "GET", path: "/payments", query: { ...query } });
  }
}

export function createDashboardApi(options: DashboardApiOptions): DashboardApi {
  return new DashboardApi(options);
}
