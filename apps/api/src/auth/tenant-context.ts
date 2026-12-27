export const SCOPES = ["read", "write", "admin"] as const;
export type Scope = (typeof SCOPES)[number];

/**
 * Who a request acts for. Derived from the API key, never from request parameters.
 * Services take it as an argument and reach tenant data only through `TenantDbService.forTenant`.
 */
export interface TenantContext {
  readonly tenantId: string;
  readonly keyId: string;
  readonly scopes: readonly Scope[];
}
