import type { Balances, CreateCustomerInput, Customer, Page, UpdateCustomerInput } from "@muxpay/shared";
import type { HttpClient } from "../http.js";
import { mutationOptions, type MutationOptions } from "./options.js";
import { paginated, type PageRequest, type Paginated } from "./pagination.js";

export class CustomersResource {
  constructor(private readonly http: HttpClient) {}

  create(input: CreateCustomerInput, options?: MutationOptions): Promise<Customer> {
    return this.http.request<Customer>({ method: "POST", path: "/customers", body: input, ...mutationOptions(options) });
  }

  list(params: PageRequest = {}): Paginated<Customer> {
    return paginated(
      (request) =>
        this.http.request<Page<Customer>>({
          method: "GET",
          path: "/customers",
          query: { limit: request.limit, cursor: request.cursor },
        }),
      params,
    );
  }

  get(id: string): Promise<Customer> {
    return this.http.request<Customer>({ method: "GET", path: `/customers/${encodeURIComponent(id)}` });
  }

  update(id: string, input: UpdateCustomerInput, options?: MutationOptions): Promise<Customer> {
    return this.http.request<Customer>({
      method: "PATCH",
      path: `/customers/${encodeURIComponent(id)}`,
      body: input,
      ...mutationOptions(options),
    });
  }

  /** What a customer holds per asset, read from the ledger postings. */
  balances(customerId: string): Promise<Balances> {
    return this.http.request<Balances>({
      method: "GET",
      path: `/customers/${encodeURIComponent(customerId)}/balances`,
    });
  }
}
