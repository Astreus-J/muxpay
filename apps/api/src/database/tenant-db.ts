import { Inject, Injectable } from "@nestjs/common";
import type { TenantContext } from "../auth/tenant-context.js";
import { PrismaService } from "./prisma.service.js";

type AnyArgs = Record<string, unknown> | undefined;
type Hook = { operation: string; args: AnyArgs; query: (args: AnyArgs) => Promise<unknown> };

/** Operations that filter by `where`; the tenant condition is ANDed in. */
const FILTERED = new Set(["findMany", "findFirst", "findFirstOrThrow", "count", "aggregate", "groupBy", "updateMany", "updateManyAndReturn", "deleteMany"]);
/** Operations that address one row by a unique `where`; the tenant is added as an extra condition. */
const UNIQUE = new Set(["findUnique", "findUniqueOrThrow", "update", "delete"]);

class TenantViolation extends Error {
  constructor(message: string) {
    super(`tenant scope: ${message}`);
  }
}

/** True when a where/data object names a tenant other than the caller's, directly or through a compound unique key. */
function namesOtherTenant(value: unknown, tenantId: string): boolean {
  if (typeof value !== "object" || value === null) return false;
  for (const [key, inner] of Object.entries(value)) {
    if (key === "tenantId")
      return (
        inner !== tenantId && !(typeof inner === "object" && inner !== null && namesOtherTenant({ tenantId: (inner as { equals?: unknown }).equals }, tenantId))
      );
    if (key.startsWith("tenantId_") && namesOtherTenant(inner, tenantId)) return true;
  }
  return false;
}

function withTenant(data: unknown, tenantId: string): Record<string, unknown> {
  const record = (data ?? {}) as Record<string, unknown>;
  if ("tenant" in record) throw new TenantViolation("nested `tenant` relation is not allowed; the tenant comes from the context");
  if (namesOtherTenant(record, tenantId)) throw new TenantViolation("data names another tenant");
  return { ...record, tenantId };
}

/**
 * Prisma extension that confines a client to one tenant. Default deny: an operation that is not
 * listed here throws instead of running unscoped.
 */
export function scopeTo(tenantId: string) {
  return async ({ operation, args, query }: Hook): Promise<unknown> => {
    const a = args ?? {};

    if (FILTERED.has(operation)) {
      if (namesOtherTenant(a["where"], tenantId)) throw new TenantViolation("where names another tenant");
      const data = a["data"];
      if (data !== undefined && namesOtherTenant(data, tenantId)) throw new TenantViolation("data names another tenant");
      return query({ ...a, where: { AND: [a["where"] ?? {}, { tenantId }] } });
    }
    if (UNIQUE.has(operation)) {
      if (namesOtherTenant(a["where"], tenantId)) throw new TenantViolation("where names another tenant");
      const data = a["data"];
      if (data !== undefined && namesOtherTenant(data, tenantId)) throw new TenantViolation("data names another tenant");
      return query({ ...a, where: { ...(a["where"] as object), tenantId } });
    }
    if (operation === "create" || operation === "createManyAndReturn" || operation === "createMany") {
      const data = a["data"];
      return query({ ...a, data: Array.isArray(data) ? data.map((row) => withTenant(row, tenantId)) : withTenant(data, tenantId) });
    }
    if (operation === "upsert") {
      if (namesOtherTenant(a["where"], tenantId) || namesOtherTenant(a["update"], tenantId)) throw new TenantViolation("upsert names another tenant");
      return query({ ...a, where: { ...(a["where"] as object), tenantId }, create: withTenant(a["create"], tenantId) });
    }
    throw new TenantViolation(`operation ${operation} is not allowed on a tenant client`);
  };
}

/** What a query hook gets and returns, as `scopeTo` and the Prisma extension see it. */
type ScopeHook = (params: Hook) => Promise<unknown>;

/**
 * Runs what a hook sends to the database as the tenant role, with the tenant set for the transaction (B-12, ADR-0016): the
 * query goes in one batch transaction after `SET LOCAL ROLE muxpay_tenant` and `set_config('app.tenant_id', ..., true)`, so
 * the row-level security policies, and not only the `WHERE tenant_id` that `scopeTo` adds, keep other tenants' rows out.
 * `SET LOCAL` and a local `set_config` end with the transaction, so a pooled connection never carries the tenant over.
 */
export function inTenantSession(prisma: PrismaService, tenantId: string, scope: ScopeHook): ScopeHook {
  return ({ operation, args, query }) =>
    scope({
      operation,
      args,
      query: async (scoped) => {
        const results = await prisma.$transaction([
          prisma.$executeRaw`SET LOCAL ROLE muxpay_tenant`,
          prisma.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`,
          query(scoped) as never,
        ]);
        return results[2];
      },
    });
}

/**
 * The only way for tenant-facing code to reach tenant-owned tables. It exposes eleven models and
 * nothing else: no raw queries, no transactions, no tenants, no global tables, and no event payloads.
 */
export interface TenantDb {
  readonly customer: PrismaService["customer"];
  readonly vault: PrismaService["vault"];
  readonly destination: PrismaService["destination"];
  readonly apiKey: PrismaService["apiKey"];
  readonly payment: PrismaService["payment"];
  readonly posting: PrismaService["posting"];
  readonly webhookEndpoint: PrismaService["webhookEndpoint"];
  readonly webhookDelivery: PrismaService["webhookDelivery"];
  readonly webhookAttempt: PrismaService["webhookAttempt"];
  readonly idempotencyKey: PrismaService["idempotencyKey"];
  readonly auditLog: PrismaService["auditLog"];
}

@Injectable()
export class TenantDbService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  forTenant(context: TenantContext): TenantDb {
    // A JavaScript caller can still pass nothing; the type system covers TypeScript callers.
    if ((context as TenantContext | undefined)?.tenantId === undefined || context.tenantId === "") {
      throw new TenantViolation("a TenantContext is required");
    }
    const hook = inTenantSession(this.prisma, context.tenantId, scopeTo(context.tenantId));
    const scoped = this.prisma.$extends({
      name: "tenant-scope",
      query: {
        customer: { $allOperations: hook },
        vault: { $allOperations: hook },
        destination: { $allOperations: hook },
        apiKey: { $allOperations: hook },
        payment: { $allOperations: hook },
        posting: { $allOperations: hook },
        webhookEndpoint: { $allOperations: hook },
        webhookDelivery: { $allOperations: hook },
        webhookAttempt: { $allOperations: hook },
        idempotencyKey: { $allOperations: hook },
        auditLog: { $allOperations: hook },
      },
    });
    return {
      customer: scoped.customer,
      vault: scoped.vault,
      destination: scoped.destination,
      apiKey: scoped.apiKey,
      payment: scoped.payment,
      posting: scoped.posting,
      webhookEndpoint: scoped.webhookEndpoint,
      webhookDelivery: scoped.webhookDelivery,
      webhookAttempt: scoped.webhookAttempt,
      idempotencyKey: scoped.idempotencyKey,
      auditLog: scoped.auditLog,
    } as unknown as TenantDb;
  }
}
