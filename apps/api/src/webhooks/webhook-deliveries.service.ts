import { Inject, Injectable } from "@nestjs/common";
import { AuditService } from "../audit/audit.service.js";
import type { TenantContext } from "../auth/tenant-context.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { decodeCursor, toPage, type Page } from "../common/pagination.js";
import { TenantDbService } from "../database/tenant-db.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { ListWebhookDeliveriesQuery, WebhookAttemptView, WebhookDeliveryView } from "./webhook-delivery.dto.js";

interface DeliveryRow {
  id: string;
  eventId: string;
  endpointId: string;
  status: "pending" | "delivered" | "failed";
  attemptCount: number;
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: Date | null;
  deliveredAt: Date | null;
  createdAt: Date;
}

interface AttemptRow {
  deliveryId: string;
  attemptNumber: number;
  attemptedAt: Date;
  statusCode: number | null;
  durationMs: number;
  error: string | null;
}

const DELIVERY_FIELDS = {
  id: true,
  eventId: true,
  endpointId: true,
  status: true,
  attemptCount: true,
  lastStatusCode: true,
  lastError: true,
  nextAttemptAt: true,
  deliveredAt: true,
  createdAt: true,
} as const;

const ATTEMPT_FIELDS = {
  deliveryId: true,
  attemptNumber: true,
  attemptedAt: true,
  statusCode: true,
  durationMs: true,
  error: true,
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = "Webhook delivery not found.";

const toAttemptView = (row: AttemptRow): WebhookAttemptView => ({
  attemptNumber: row.attemptNumber,
  attemptedAt: row.attemptedAt.toISOString(),
  statusCode: row.statusCode,
  durationMs: row.durationMs,
  error: row.error,
});

const toDeliveryView = (row: DeliveryRow, attempts: WebhookAttemptView[]): WebhookDeliveryView => ({
  id: row.id,
  eventId: row.eventId,
  endpointId: row.endpointId,
  status: row.status,
  attemptCount: row.attemptCount,
  lastStatusCode: row.lastStatusCode,
  lastError: row.lastError,
  nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
  deliveredAt: row.deliveredAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  attempts,
});

/** The filters as Prisma conditions. Absent filters add nothing (`exactOptionalPropertyTypes` forbids an explicit undefined). */
function filtersOf(query: ListWebhookDeliveriesQuery): Prisma.WebhookDeliveryWhereInput[] {
  const { endpointId, status, cursor } = query;
  const conditions: Prisma.WebhookDeliveryWhereInput[] = [];
  if (endpointId !== undefined) conditions.push({ endpointId });
  if (status !== undefined) conditions.push({ status });
  if (cursor !== undefined) conditions.push({ id: { gt: decodeCursor(cursor) } });
  return conditions;
}

/**
 * The delivery log (W-06): one tenant's deliveries, oldest first, each with its attempts. The event payload is never
 * read here, and an attempt carries only the answer's status, duration and short error, never a response body. Manual
 * redelivery (W-07) requeues a failed or delivered row under the same event id.
 */
@Injectable()
export class WebhookDeliveriesService {
  constructor(
    @Inject(TenantDbService) private readonly db: TenantDbService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(context: TenantContext, query: ListWebhookDeliveriesQuery): Promise<Page<WebhookDeliveryView>> {
    const db = this.db.forTenant(context);
    const rows = await db.webhookDelivery.findMany({
      where: { AND: filtersOf(query) },
      orderBy: { id: "asc" },
      take: query.limit + 1,
      select: DELIVERY_FIELDS,
    });
    const attempts = await db.webhookAttempt.findMany({
      where: { deliveryId: { in: rows.map((row) => row.id) } },
      orderBy: [{ deliveryId: "asc" }, { attemptNumber: "asc" }],
      select: ATTEMPT_FIELDS,
    });
    const byDelivery = new Map<string, WebhookAttemptView[]>();
    for (const attempt of attempts) {
      const list = byDelivery.get(attempt.deliveryId) ?? [];
      list.push(toAttemptView(attempt));
      byDelivery.set(attempt.deliveryId, list);
    }
    return toPage(rows, query.limit, (row) => toDeliveryView(row, byDelivery.get(row.id) ?? []));
  }

  /**
   * Queues one more attempt for a failed or delivered delivery (W-07). The delivery row, its event and its attempt log
   * stay the same, so the receiver gets the same `MuxPay-Event-Id` and the same stored bytes. The attempt number keeps
   * counting from the log, which is append-only; a delivery already pending is refused because it is already queued.
   */
  async redeliver(context: TenantContext, id: string, ip: string | null): Promise<WebhookDeliveryView> {
    if (!UUID.test(id)) throw new AppException(404, ErrorCode.NotFound, NOT_FOUND);
    const db = this.db.forTenant(context);
    const row = await db.webhookDelivery.findUnique({ where: { id }, select: DELIVERY_FIELDS });
    if (row === null) throw new AppException(404, ErrorCode.NotFound, NOT_FOUND);
    if (row.status === "pending") {
      throw new AppException(409, ErrorCode.Conflict, "The delivery is already pending; a redelivery is already queued.");
    }
    const endpoint = await db.webhookEndpoint.findUnique({ where: { id: row.endpointId }, select: { status: true } });
    if (endpoint?.status !== "active") {
      throw new AppException(409, ErrorCode.Conflict, "The endpoint is disabled; enable a new endpoint to receive the event.");
    }

    const now = new Date();
    // Conditional on the state just read, so two concurrent redeliveries queue one attempt and the second gets 409.
    const changed = await db.webhookDelivery.updateMany({
      where: { id, status: { in: ["failed", "delivered"] } },
      data: { status: "pending", nextAttemptAt: now, deliveredAt: null },
    });
    if (changed.count !== 1) {
      throw new AppException(409, ErrorCode.Conflict, "The delivery changed while the redelivery was requested; retry shortly.");
    }

    const updated = await db.webhookDelivery.findUniqueOrThrow({ where: { id }, select: DELIVERY_FIELDS });
    const attempts = await db.webhookAttempt.findMany({
      where: { deliveryId: id },
      orderBy: { attemptNumber: "asc" },
      select: ATTEMPT_FIELDS,
    });
    await this.audit.record(context, {
      action: "webhook_delivery.redelivered",
      resourceType: "webhook_delivery",
      resourceId: id,
      ip,
      details: { eventId: row.eventId, endpointId: row.endpointId, attemptCount: updated.attemptCount },
    });
    return toDeliveryView(updated, attempts.map(toAttemptView));
  }
}
