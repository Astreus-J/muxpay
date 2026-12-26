import type { CreatedWebhookEndpoint, CreateWebhookEndpointInput, RotatedWebhookEndpoint, WebhookEndpoint, WebhookEndpointList } from "@muxpay/shared";
import type { HttpClient } from "../http.js";
import { mutationOptions, type MutationOptions } from "./options.js";

export class WebhookEndpointsResource {
  constructor(private readonly http: HttpClient) {}

  /**
   * Registers an endpoint; the response carries the signing secret once. This route refuses
   * Idempotency-Key (a stored response would keep the secret), so none is sent.
   */
  create(input: CreateWebhookEndpointInput): Promise<CreatedWebhookEndpoint> {
    return this.http.request<CreatedWebhookEndpoint>({
      method: "POST",
      path: "/webhook-endpoints",
      body: input,
      idempotencyKey: false,
    });
  }

  list(): Promise<WebhookEndpointList> {
    return this.http.request<WebhookEndpointList>({ method: "GET", path: "/webhook-endpoints" });
  }

  /**
   * Issues a new signing secret, returned once; the old one is signed alongside until `previousSecretExpiresAt`.
   * Like `create`, this route refuses Idempotency-Key, so none is sent.
   */
  rotateSecret(id: string): Promise<RotatedWebhookEndpoint> {
    return this.http.request<RotatedWebhookEndpoint>({
      method: "POST",
      path: `/webhook-endpoints/${encodeURIComponent(id)}/rotate-secret`,
      idempotencyKey: false,
    });
  }

  /** Disables an endpoint; disabling a disabled one is idempotent. */
  disable(id: string, options?: MutationOptions): Promise<WebhookEndpoint> {
    return this.http.request<WebhookEndpoint>({
      method: "DELETE",
      path: `/webhook-endpoints/${encodeURIComponent(id)}`,
      ...mutationOptions(options),
    });
  }
}
