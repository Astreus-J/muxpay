import type { Asset, Page, RegisterAssetInput } from "@muxpay/shared";
import type { HttpClient } from "../http.js";
import { mutationOptions, type MutationOptions } from "./options.js";
import { paginated, type PageRequest, type Paginated } from "./pagination.js";

export class AssetsResource {
  constructor(private readonly http: HttpClient) {}

  register(input: RegisterAssetInput, options?: MutationOptions): Promise<Asset> {
    return this.http.request<Asset>({ method: "POST", path: "/assets", body: input, ...mutationOptions(options) });
  }

  list(params: PageRequest = {}): Paginated<Asset> {
    return paginated(
      (request) =>
        this.http.request<Page<Asset>>({
          method: "GET",
          path: "/assets",
          query: { limit: request.limit, cursor: request.cursor },
        }),
      params,
    );
  }
}
