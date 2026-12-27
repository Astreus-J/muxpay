import { Inject, Injectable } from "@nestjs/common";
import type { TenantContext } from "../auth/tenant-context.js";
import { TenantDbService } from "../database/tenant-db.js";
import { recordAudit, type AuditAction, type AuditDetails } from "./audit.js";

export interface AuditInput {
  action: AuditAction;
  resourceType: string;
  resourceId: string;
  ip?: string | null;
  details?: AuditDetails;
}

/** What controllers and services call to write the audit trail of a request. The tenant and the actor come from the context. */
@Injectable()
export class AuditService {
  constructor(@Inject(TenantDbService) private readonly db: TenantDbService) {}

  async record(ctx: TenantContext, input: AuditInput): Promise<void> {
    await recordAudit(this.db.forTenant(ctx), { ...input, tenantId: ctx.tenantId, actorKeyId: ctx.keyId });
  }
}
