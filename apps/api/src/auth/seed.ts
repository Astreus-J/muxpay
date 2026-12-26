import { recordAudit } from "../audit/audit.js";
import type { PrismaService } from "../database/prisma.service.js";
import { generateApiKey } from "./api-key.js";
import { SCOPES, type Scope } from "./tenant-context.js";

export interface SeedOptions {
  /** Name for a new tenant. Ignored when tenantId is given. */
  name?: string;
  /** Add a key to an existing tenant instead of creating one. */
  tenantId?: string;
  scopes?: readonly Scope[];
  expiresInDays?: number;
  /** Who ran the command, for the audit trail. */
  operator?: string;
}

export interface SeededKey {
  tenantId: string;
  keyId: string;
  prefix: string;
  scopes: readonly Scope[];
  expiresAt: Date | null;
  /** The only copy of the secret. Print it once and drop it. */
  key: string;
}

/**
 * Creates a tenant (or uses one) and one API key, and writes `api_key.created` in the same transaction as the key.
 * `operator` says who ran the command; the secret is never part of the entry. Retries the rare prefix collision.
 */
export async function createTenantKey(prisma: Pick<PrismaService, "tenant" | "$transaction">, pepper: string, options: SeedOptions = {}): Promise<SeededKey> {
  const scopes = options.scopes ?? (["read", "write"] as const);
  for (const scope of scopes) if (!SCOPES.includes(scope)) throw new Error(`unknown scope: ${scope}`);
  const expiresAt = options.expiresInDays === undefined ? null : new Date(Date.now() + options.expiresInDays * 86_400_000);

  const tenantId = options.tenantId ?? (await prisma.tenant.create({ data: { name: options.name ?? "default" } })).id;
  for (let attempt = 0; attempt < 5; attempt++) {
    const generated = generateApiKey(pepper);
    try {
      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.apiKey.create({
          data: { tenantId, prefix: generated.prefix, keyHash: new Uint8Array(generated.hash), scopes: [...scopes], expiresAt },
        });
        await recordAudit(tx, {
          tenantId,
          actorKeyId: null,
          action: "api_key.created",
          resourceType: "api_key",
          resourceId: created.id,
          details: { prefix: generated.prefix, scopes: [...scopes], expiresAt: expiresAt?.toISOString() ?? null, operator: options.operator ?? null },
        });
        return created;
      });
      return { tenantId, keyId: row.id, prefix: generated.prefix, scopes, expiresAt, key: generated.key };
    } catch (err) {
      if ((err as { code?: string }).code !== "P2002") throw err;
    }
  }
  throw new Error("could not allocate a unique API key prefix");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RevokedKey {
  tenantId: string;
  keyId: string;
  /** False when the key had been revoked before: nothing changed and nothing was written. */
  changed: boolean;
}

/** Revokes a key and writes `api_key.revoked` in the same transaction. Revoking a revoked key changes nothing. */
export async function revokeApiKey(prisma: Pick<PrismaService, "$transaction">, keyId: string, operator: string | null = null): Promise<RevokedKey> {
  if (!UUID.test(keyId)) throw new Error("--key-id must be a UUID");
  return prisma.$transaction(async (tx) => {
    const key = await tx.apiKey.findUnique({ where: { id: keyId }, select: { tenantId: true, prefix: true, revokedAt: true } });
    if (key === null) throw new Error(`no API key with id ${keyId}`);
    if (key.revokedAt !== null) return { tenantId: key.tenantId, keyId, changed: false };
    // Conditional, so two operators revoking at once write one entry.
    const { count } = await tx.apiKey.updateMany({ where: { id: keyId, revokedAt: null }, data: { revokedAt: new Date() } });
    if (count === 0) return { tenantId: key.tenantId, keyId, changed: false };
    await recordAudit(tx, {
      tenantId: key.tenantId,
      actorKeyId: null,
      action: "api_key.revoked",
      resourceType: "api_key",
      resourceId: keyId,
      details: { prefix: key.prefix, operator },
    });
    return { tenantId: key.tenantId, keyId, changed: true };
  });
}
