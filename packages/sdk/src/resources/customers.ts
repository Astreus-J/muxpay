import type { Balances } from "@muxpay/shared";
import type { HttpClient } from "../http.js";

export class CustomersResource {
  constructor(private readonly http: HttpClient) {}

  /** What a customer holds per asset, read from the ledger postings. */
  balances(customerId: string): Promise<Balances> {
    return this.http.request<Balances>({
      method: "GET",
      path: `/customers/${encodeURIComponent(customerId)}/balances`,
    });
  }
}
