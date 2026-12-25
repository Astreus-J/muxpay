/**
 * @muxpay/sdk entry point. No runtime dependencies (ADR-0009): the types below come from
 * @muxpay/shared and are erased at build time.
 */
export { BROWSER_WARNING, MuxPay } from "./client.js";
export type { MuxPayOptions } from "./client.js";
export { HttpClient } from "./http.js";
export type { FetchLike, HttpClientOptions, Query, RequestOptions } from "./http.js";
export {
  ApiKeysResource,
  AssetsResource,
  CustomersResource,
  DestinationsResource,
  mutationOptions,
  paginated,
  PaymentsResource,
  VaultsResource,
  WebhookEndpointsResource,
} from "./resources/index.js";
export type { ListDestinationsParams, ListPaymentsParams, MutationOptions, Page, PageRequest, Paginated } from "./resources/index.js";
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
  ApiKey,
  ApiKeyList,
  ApiKeyScope,
  Asset,
  Balances,
  CreateCustomerInput,
  CreateDestinationInput,
  CreatedApiKey,
  CreatedWebhookEndpoint,
  CreateApiKeyInput,
  CreateWebhookEndpointInput,
  Customer,
  CustomerBalance,
  Destination,
  Network,
  Payment,
  PaymentConfirmedData,
  PaymentConfirmedEvent,
  PaymentFilters,
  PaymentPostings,
  RotatedWebhookEndpoint,
  PaymentStatus,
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
  VaultAssetBalance,
  VaultBalances,
  WebhookEndpoint,
  WebhookEndpointList,
  WebhookEndpointStatus,
  WebhookEvent,
  WebhookEventType,
} from "@muxpay/shared";
