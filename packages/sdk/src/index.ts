/**
 * @muxpay/sdk entry point. No runtime dependencies (ADR-0009): the types below come from
 * @muxpay/shared and are erased at build time.
 */
export { BROWSER_WARNING, MuxPay } from "./client.js";
export type { MuxPayOptions } from "./client.js";
export { HttpClient } from "./http.js";
export type { FetchLike, HttpClientOptions, Query, RequestOptions } from "./http.js";
export {
  AssetsResource,
  CustomersResource,
  DestinationsResource,
  mutationOptions,
  paginated,
  VaultsResource,
  WebhookEndpointsResource,
} from "./resources/index.js";
export type { ListDestinationsParams, MutationOptions, Page, PageRequest, Paginated } from "./resources/index.js";
export {
  apiErrorFor,
  AuthenticationError,
  ConflictError,
  MuxPayApiError,
  MuxPayConnectionError,
  MuxPayError,
  MuxPaySignatureError,
  NotFoundError,
  PermissionError,
  RateLimitError,
  ValidationError,
} from "./errors.js";
export type { ApiErrorResponse, SignatureErrorCode } from "./errors.js";
export type {
  ApiErrorCode,
  Asset,
  CreateCustomerInput,
  CreateDestinationInput,
  CreatedWebhookEndpoint,
  CreateWebhookEndpointInput,
  Customer,
  Destination,
  Network,
  PaymentConfirmedData,
  PaymentConfirmedEvent,
  PaymentUnattributedData,
  PaymentUnattributedEvent,
  ProblemDetails,
  ProblemFieldError,
  ReconciliationMismatchCause,
  ReconciliationMismatchData,
  ReconciliationMismatchEvent,
  RegisterAssetInput,
  RegisterVaultInput,
  UpdateCustomerInput,
  Vault,
  VaultAsset,
  WebhookEndpoint,
  WebhookEndpointList,
  WebhookEndpointStatus,
  WebhookEvent,
  WebhookEventType,
} from "@muxpay/shared";
