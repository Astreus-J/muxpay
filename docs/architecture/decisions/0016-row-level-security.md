# ADR-0016: Row-level security as a second layer of tenant isolation

Status: Proposed · Date: 2026-12-22

## Context
Tenant isolation was one layer (ADR-0003, security architecture): the tenant-scoped client (`TenantDbService`) puts `tenant_id` in every query it sends. A query written without it, in a service that skips the client, would read every tenant's rows. FR-22 (B-12) asks for a layer under the code, so that a missing `WHERE tenant_id` cannot leak rows.

## Decision
- **A role for tenant-facing queries.** `muxpay_tenant` is `NOLOGIN`, not a superuser, without `BYPASSRLS`. Nobody connects as it. The connection keeps its own role, and tenant-facing code switches to `muxpay_tenant` for one transaction with `SET LOCAL ROLE`, then sets `app.tenant_id` with `set_config(..., true)`. Both end with the transaction, so a pooled connection never carries a tenant to the next request.
- **One policy per tenant table.** Every table with a `tenant_id` (15 today) has `ENABLE ROW LEVEL SECURITY` and a policy `tenant_isolation` for `muxpay_tenant`: `USING` and `WITH CHECK` `tenant_id = app_tenant_id()`. `app_tenant_id()` returns `NULL` when the setting is unset or empty, so a statement that forgot to set it sees no rows (it does not fail in a cast). A test lists the tables that have a `tenant_id` and fails for one without the policy, so a new table cannot be forgotten. `vault_assets`, which has no `tenant_id`, is visible with its vault.
- **Where it applies.** The tenant client (`forTenant`) wraps every operation in a batch transaction: `SET LOCAL ROLE`, `set_config`, the query (`inTenantSession` in `tenant-db.ts`). `scopeTo` (the `WHERE tenant_id`) stays: the two layers are independent.
- **The system role.** The indexer, the delivery worker, authentication (which looks a key up before the tenant is known), the command line tools and the services that open their own transaction work across tenants or before one is known. They use the connection's own role, the owner of the tables, which is not forced through the policies (no `FORCE ROW LEVEL SECURITY`).
- **Least privilege on top.** `muxpay_tenant` writes only what the tenant-facing code writes (customers, vaults, destinations, endpoints, keys, idempotency keys, audit rows by insert) and only reads the rest. It has no access to `raw_events`, `chain_cursors`, `gap_acceptances`, `tenants` or `vault_mux_counters`. The trigger that creates a vault's mux counter is `SECURITY DEFINER` with a fixed search path, because the tenant must not touch the counters of other vaults.

## Alternatives considered
- **A second login role for the API (a separate connection string).** Simpler for the database, and RLS would then apply without `SET ROLE`. Rejected for now: it needs a second pool and a second secret, and the indexer, worker and authentication still need the system role in the same process. `SET LOCAL ROLE` works with the single connection the project has, also when it is a superuser (as in the development compose file).
- **`FORCE ROW LEVEL SECURITY` with the tenant in a setting for every process.** The indexer and worker would then need a policy that lets them see every tenant, which is a bypass written as a policy. A system role that is simply not filtered says what it is.
- **Policies on `current_user` and one login role per tenant.** Does not scale to tenants created at runtime and breaks pooling.

## Consequences
+ A query with no tenant condition returns only the caller's rows, and a write for another tenant is refused (`42501`), tested by sending such queries on purpose.
+ The whole HTTP integration suite now runs through the policies.
− What this does not stop: code that runs as the system role (a service that uses `PrismaService` directly) is not filtered, and a SQL injection could `RESET ROLE`. The layer protects against a forgotten condition, not against arbitrary SQL. Services that open their own transaction (`destinations`, `reconciliation`, the registry) validate through the tenant client first and still run as the system role: moving them to the tenant role needs grants on the mux counters and the outbox, and is left for a later change.
− Each tenant-facing operation is three statements in one transaction instead of one.
− The connecting user must be a member of `muxpay_tenant`. The migration grants it to the user that runs it; when the application connects as another user, run `GRANT muxpay_tenant TO <that user>`. Without it every tenant request fails with `permission denied to set role`, loudly.
- A new table the tenant code needs must be granted to `muxpay_tenant` in its migration, with the policy above.
