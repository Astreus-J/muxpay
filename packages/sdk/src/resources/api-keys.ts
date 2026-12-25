import type { ApiKey, ApiKeyList, CreatedApiKey, CreateApiKeyInput, CurrentApiKey } from "@muxpay/shared";
import type { HttpClient } from "../http.js";
import { mutationOptions, type MutationOptions } from "./options.js";

/** The tenant's own API keys. Management needs a key with the `admin` scope; `current` needs only `read`. */
export class ApiKeysResource {
  constructor(private readonly http: HttpClient) {}

  /** What the key that makes the request may do: its id and scopes. */
  current(): Promise<CurrentApiKey> {
    return this.http.request<CurrentApiKey>({ method: "GET", path: "/api-keys/current" });
  }

  /** The tenant's keys, oldest first, revoked and expired ones included; never a secret or a hash. */
  list(): Promise<ApiKeyList> {
    return this.http.request<ApiKeyList>({ method: "GET", path: "/api-keys" });
  }

  /**
   * Creates a key; the response carries the key once. This route refuses Idempotency-Key (a stored response would
   * keep the key), so none is sent.
   */
  create(input: CreateApiKeyInput): Promise<CreatedApiKey> {
    return this.http.request<CreatedApiKey>({ method: "POST", path: "/api-keys", body: input, idempotencyKey: false });
  }

  /** Revokes a key at once; revoking a revoked key is idempotent. The key making the request cannot revoke itself. */
  revoke(id: string, options?: MutationOptions): Promise<ApiKey> {
    return this.http.request<ApiKey>({ method: "DELETE", path: `/api-keys/${encodeURIComponent(id)}`, ...mutationOptions(options) });
  }
}
