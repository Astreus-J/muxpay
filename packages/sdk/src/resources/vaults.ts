import type { EnableVaultAssetInput, Page, RegisterVaultInput, Vault, VaultAsset } from "@muxpay/shared";
import type { HttpClient } from "../http.js";
import { mutationOptions, type MutationOptions } from "./options.js";
import { paginated, type PageRequest, type Paginated } from "./pagination.js";

export class VaultsResource {
  constructor(private readonly http: HttpClient) {}

  register(input: RegisterVaultInput, options?: MutationOptions): Promise<Vault> {
    return this.http.request<Vault>({ method: "POST", path: "/vaults", body: input, ...mutationOptions(options) });
  }

  list(params: PageRequest = {}): Paginated<Vault> {
    return paginated(
      (request) =>
        this.http.request<Page<Vault>>({
          method: "GET",
          path: "/vaults",
          query: { limit: request.limit, cursor: request.cursor },
        }),
      params,
    );
  }

  get(id: string): Promise<Vault> {
    return this.http.request<Vault>({ method: "GET", path: `/vaults/${encodeURIComponent(id)}` });
  }

  /** Enables an asset on a vault, accepting either the input object or the asset id directly. */
  enableAsset(vaultId: string, asset: string | EnableVaultAssetInput, options?: MutationOptions): Promise<VaultAsset> {
    const body: EnableVaultAssetInput = typeof asset === "string" ? { assetId: asset } : { assetId: asset.assetId };
    return this.http.request<VaultAsset>({
      method: "POST",
      path: `/vaults/${encodeURIComponent(vaultId)}/assets`,
      body,
      ...mutationOptions(options),
    });
  }
}
