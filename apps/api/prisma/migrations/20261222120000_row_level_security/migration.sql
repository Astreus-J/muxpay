-- Row-level security as a second layer of tenant isolation (B-12, ADR-0016).
--
-- The first layer is the tenant-scoped client (`TenantDbService`): every query it sends names the tenant. This layer
-- makes a query that forgot the tenant return nothing instead of everything. Tenant-facing code runs each statement
-- as `muxpay_tenant`, with `app.tenant_id` set for the transaction (`SET LOCAL ROLE`, `set_config(..., true)`), and the
-- policies below show that role only the rows of that tenant.
--
-- Everything else (the indexer, the delivery worker, authentication, the command line tools) connects as the role that
-- owns the tables. That role is the system role: it is not forced through the policies (no FORCE ROW LEVEL SECURITY),
-- because those processes work across tenants by design.

-- The role the tenant-facing code switches to. NOLOGIN: nobody connects as it, a session only switches to it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'muxpay_tenant') THEN
    BEGIN
      CREATE ROLE muxpay_tenant NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      NULL; -- another migration run created it first (parallel test databases share the server's roles)
    END;
  END IF;
  -- The connecting user must be allowed to switch to it. A superuser always is; when the application connects as another
  -- user than the one that migrates, grant it there: GRANT muxpay_tenant TO <that user>.
  BEGIN
    EXECUTE format('GRANT muxpay_tenant TO %I', current_user);
  EXCEPTION WHEN OTHERS THEN
    IF NOT pg_has_role(current_user, 'muxpay_tenant', 'USAGE') THEN RAISE; END IF;
  END;
END $$;

-- The tenant of the transaction, or NULL when none was set (an unset or empty setting both mean "no tenant"), so a
-- statement that forgot to set it sees no rows instead of failing in a cast.
CREATE FUNCTION app_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

-- One policy on every table that has a tenant_id. USING hides other tenants' rows; WITH CHECK refuses to write one.
DO $$
DECLARE
  tenant_table text;
BEGIN
  FOREACH tenant_table IN ARRAY ARRAY[
    'api_keys', 'customers', 'vaults', 'destinations', 'accounts', 'journals', 'postings', 'payments',
    'webhook_endpoints', 'webhook_events', 'webhook_deliveries', 'webhook_attempts', 'idempotency_keys', 'audit_log',
    'vault_movements'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tenant_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL TO muxpay_tenant USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id())',
      tenant_table
    );
  END LOOP;
END $$;

-- A vault's assets have no tenant_id of their own: they are visible with the vault, which the policy above already filters.
ALTER TABLE "vault_assets" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "vault_assets" FOR SELECT TO muxpay_tenant USING (EXISTS (SELECT 1 FROM "vaults" WHERE "vaults"."id" = "vault_assets"."vault_id"));

-- What the tenant role may do. Least privilege on top of the policies: the tenant-facing code writes customers (the one table whose rows a tenant may delete),
-- destinations, webhook endpoints and idempotency keys, appends audit rows, and only reads the rest. It has no access to
-- the chain tables (raw_events, chain_cursors, gap_acceptances), to tenants or to the mux counters.
GRANT USAGE ON SCHEMA public TO muxpay_tenant;
GRANT SELECT ON "assets", "vault_assets", "accounts", "journals", "payments", "postings", "vault_movements", "webhook_events", "webhook_deliveries", "webhook_attempts" TO muxpay_tenant;
GRANT SELECT, INSERT, UPDATE ON "vaults", "destinations", "webhook_endpoints", "api_keys" TO muxpay_tenant;
-- A manual redelivery (W-07) puts a delivery back in the queue: only the columns it changes, so a tenant cannot rewrite who a delivery
-- goes to or what it has already recorded.
GRANT UPDATE ("status", "next_attempt_at", "delivered_at") ON "webhook_deliveries" TO muxpay_tenant;
GRANT SELECT, INSERT, UPDATE, DELETE ON "customers" TO muxpay_tenant;
GRANT SELECT, INSERT, UPDATE, DELETE ON "idempotency_keys" TO muxpay_tenant;
GRANT SELECT, INSERT ON "audit_log" TO muxpay_tenant;

-- Inserting a vault creates its mux counter through a trigger. The tenant role has no access to the counters (they are
-- global, with no tenant_id, and a tenant must not move another vault's), so the trigger function runs with its owner's
-- rights. It only inserts the counter row of the vault it was fired for, and its search path is fixed so a tenant cannot
-- put its own objects in front.
ALTER FUNCTION create_vault_mux_counter() SECURITY DEFINER SET search_path = public, pg_temp;
