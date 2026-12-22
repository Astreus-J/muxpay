import { randomBytes } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { WebhookEventType } from "@muxpay/shared";
import { AuditService } from "../audit/audit.service.js";
import type { TenantContext } from "../auth/tenant-context.js";
import type { AppConfig } from "../common/config.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { SecretBox } from "../common/secret-box.js";
import { APP_CONFIG, SECRET_BOX } from "../common/tokens.js";
import { TenantDbService } from "../database/tenant-db.js";
import type { CreatedWebhookEndpointView, RotatedWebhookEndpointView, WebhookEndpointView } from "./webhook-endpoint.dto.js";
import { validateWebhookUrl } from "./webhook-url.js";

/** `whsec_` + 32 random bytes in base64url (webhook-security.md). */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

/** Binds a sealed secret to its tenant: a ciphertext copied to another tenant's row does not open. */
export function webhookSecretContext(tenantId: string): string {
  return `webhook-endpoint-secret:${tenantId}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = "Webhook endpoint not found.";

interface EndpointRow {
  id: string;
  url: string;
  events: string[];
  status: "active" | "disabled";
  createdAt: Date;
  disabledAt: Date | null;
}

const VIEW_FIELDS = { id: true, url: true, events: true, status: true, createdAt: true, disabledAt: true } as const;

function toView(row: EndpointRow): WebhookEndpointView {
  return {
    id: row.id,
    url: row.url,
    events: row.events as WebhookEventType[],
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    disabledAt: row.disabledAt?.toISOString() ?? null,
  };
}

@Injectable()
export class WebhookEndpointsService {
  constructor(
    @Inject(TenantDbService) private readonly db: TenantDbService,
    @Inject(SECRET_BOX) private readonly secrets: SecretBox,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async create(ctx: TenantContext, input: { url: string; events: readonly WebhookEventType[] }, ip: string | null): Promise<CreatedWebhookEndpointView> {
    const checked = validateWebhookUrl(input.url, { allowPrivateTargets: this.config.WEBHOOK_ALLOW_PRIVATE_TARGETS });
    if (!checked.ok) throw new AppException(400, ErrorCode.ValidationFailed, `url ${checked.reason}.`);

    const secret = generateWebhookSecret();
    const sealed = this.secrets.seal(secret, webhookSecretContext(ctx.tenantId));
    const row = await this.db.forTenant(ctx).webhookEndpoint.create({
      data: {
        tenantId: ctx.tenantId,
        url: checked.url,
        events: [...input.events],
        secretCiphertext: new Uint8Array(sealed.ciphertext),
        secretKeyId: sealed.keyId,
      },
      select: VIEW_FIELDS,
    });
    // Neither the secret nor the address goes in: a URL often carries a token in its path or query, and the trail can
    // never be edited afterwards. The host says where, and the resource id leads to the endpoint's own row.
    await this.audit.record(ctx, {
      action: "webhook_endpoint.created",
      resourceType: "webhook_endpoint",
      resourceId: row.id,
      ip,
      details: { host: new URL(row.url).host, events: row.events },
    });
    return { ...toView(row), secret };
  }

  async list(ctx: TenantContext): Promise<WebhookEndpointView[]> {
    const rows = await this.db.forTenant(ctx).webhookEndpoint.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: VIEW_FIELDS });
    return rows.map(toView);
  }

  /**
   * Issues a new signing secret and keeps the replaced one encrypted for the configured overlap (W-08), so the delivery
   * worker can sign with both while receivers switch over. Returns the new secret once, like creation. A disabled
   * endpoint is refused: nothing would be signed with the new secret anyway.
   */
  async rotateSecret(ctx: TenantContext, id: string, ip: string | null): Promise<RotatedWebhookEndpointView> {
    if (!UUID.test(id)) throw new AppException(404, ErrorCode.NotFound, NOT_FOUND);
    const endpoints = this.db.forTenant(ctx).webhookEndpoint;
    const row = await endpoints.findUnique({
      where: { id },
      select: { ...VIEW_FIELDS, secretCiphertext: true, secretKeyId: true },
    });
    if (row === null) throw new AppException(404, ErrorCode.NotFound, NOT_FOUND);
    if (row.status === "disabled") throw new AppException(409, ErrorCode.Conflict, "Webhook endpoint is disabled.");

    const secret = generateWebhookSecret();
    const sealed = this.secrets.seal(secret, webhookSecretContext(ctx.tenantId));
    const overlapSeconds = this.config.WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS;
    const previousSecretExpiresAt = overlapSeconds === 0 ? null : new Date(Date.now() + overlapSeconds * 1000);
    const updated = await endpoints.update({
      where: { id },
      data: {
        secretCiphertext: new Uint8Array(sealed.ciphertext),
        secretKeyId: sealed.keyId,
        previousSecretCiphertext: previousSecretExpiresAt === null ? null : row.secretCiphertext,
        previousSecretKeyId: previousSecretExpiresAt === null ? null : row.secretKeyId,
        previousSecretExpiresAt,
      },
      select: VIEW_FIELDS,
    });
    await this.audit.record(ctx, {
      action: "webhook_endpoint.secret_rotated",
      resourceType: "webhook_endpoint",
      resourceId: id,
      ip,
      details: {
        host: new URL(updated.url).host,
        previousSecretExpiresAt: previousSecretExpiresAt?.toISOString() ?? null,
      },
    });
    return { ...toView(updated), secret, previousSecretExpiresAt: previousSecretExpiresAt?.toISOString() ?? null };
  }

  /** Disables an endpoint; disabling a disabled one changes nothing. Another tenant's id is "not found". */
  async disable(ctx: TenantContext, id: string, ip: string | null): Promise<WebhookEndpointView> {
    if (!UUID.test(id)) throw new AppException(404, ErrorCode.NotFound, NOT_FOUND);
    const endpoints = this.db.forTenant(ctx).webhookEndpoint;
    const row = await endpoints.findUnique({ where: { id }, select: VIEW_FIELDS });
    if (row === null) throw new AppException(404, ErrorCode.NotFound, NOT_FOUND);
    if (row.status === "disabled") return toView(row);
    const updated = await endpoints.update({ where: { id }, data: { status: "disabled", disabledAt: new Date() }, select: VIEW_FIELDS });
    await this.audit.record(ctx, {
      action: "webhook_endpoint.disabled",
      resourceType: "webhook_endpoint",
      resourceId: id,
      ip,
      details: { host: new URL(updated.url).host },
    });
    return toView(updated);
  }
}
