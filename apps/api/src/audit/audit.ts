import type { Prisma } from "../generated/prisma/client.js";

/** What is audited, as `<resource>.<verb>`. A new kind of action is added here, so the trail has a closed vocabulary. */
export const AUDIT_ACTIONS = [
  "api_key.created",
  "api_key.revoked",
  "payment.reversed",
  "payment.assigned",
  "ledger.adjusted",
  "webhook_delivery.redelivered",
  "webhook_endpoint.created",
  "webhook_endpoint.disabled",
  "webhook_endpoint.secret_rotated",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export type AuditDetails = Record<string, Prisma.InputJsonValue | null>;

export interface AuditEntry {
  tenantId: string;
  /** The API key that made the request; `null` for an operator at the command line. */
  actorKeyId: string | null;
  action: AuditAction;
  resourceType: string;
  resourceId: string;
  /** The caller's address; `null` when there is none (the command line). */
  ip?: string | null;
  details?: AuditDetails;
}

/** Names that hold a secret. A detail with one of them is a bug, so it is refused instead of stored. */
const SECRET_NAME = /secret|password|passwd|token|authorization|credential|private|key_?hash|ciphertext|\bkey\b|api_?key$/i;

/** Walks the details and throws on the first key whose name says it carries a secret. */
export function assertNoSecrets(details: unknown, path = "details"): void {
  if (Array.isArray(details)) {
    details.forEach((item, index) => assertNoSecrets(item, `${path}[${index}]`));
    return;
  }
  if (typeof details !== "object" || details === null) return;
  for (const [name, value] of Object.entries(details)) {
    if (SECRET_NAME.test(name)) throw new TypeError(`${path}.${name} looks like a secret and must not be written to the audit log`);
    assertNoSecrets(value, `${path}.${name}`);
  }
}

/** The part of a Prisma client (or transaction) that writes audit rows, so a caller can write inside its own transaction. */
export interface AuditWriter {
  auditLog: Pick<Prisma.TransactionClient["auditLog"], "create">;
}

/** Writes one audit row with the client it is given: pass a transaction to make the row part of the change it records. */
export async function recordAudit(client: AuditWriter, entry: AuditEntry): Promise<void> {
  const details = entry.details ?? {};
  assertNoSecrets(details);
  await client.auditLog.create({
    data: {
      tenantId: entry.tenantId,
      actorKeyId: entry.actorKeyId,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      ip: entry.ip ?? null,
      details,
    },
  });
}
