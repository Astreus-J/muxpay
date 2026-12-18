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

/** Creates a tenant (or uses one) and one API key. Retries the rare prefix collision. */
export async function createTenantKey(prisma: Pick<PrismaService, "tenant" | "apiKey">, pepper: string, options: SeedOptions = {}): Promise<SeededKey> {
  const scopes = options.scopes ?? (["read", "write"] as const);
  for (const scope of scopes) if (!SCOPES.includes(scope)) throw new Error(`unknown scope: ${scope}`);
  const expiresAt = options.expiresInDays === undefined ? null : new Date(Date.now() + options.expiresInDays * 86_400_000);

  const tenantId = options.tenantId ?? (await prisma.tenant.create({ data: { name: options.name ?? "default" } })).id;
  for (let attempt = 0; attempt < 5; attempt++) {
    const generated = generateApiKey(pepper);
    try {
      const row = await prisma.apiKey.create({
        data: { tenantId, prefix: generated.prefix, keyHash: new Uint8Array(generated.hash), scopes: [...scopes], expiresAt },
      });
      return { tenantId, keyId: row.id, prefix: generated.prefix, scopes, expiresAt, key: generated.key };
    } catch (err) {
      if ((err as { code?: string }).code !== "P2002") throw err;
    }
  }
  throw new Error("could not allocate a unique API key prefix");
}
