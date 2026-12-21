import { Inject, Injectable } from "@nestjs/common";
import type { TenantContext } from "../auth/tenant-context.js";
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
 * read here, and an attempt carries only the answer's status, duration and short error, never a response body.
 */
@Injectable()
export class WebhookDeliveriesService {
  constructor(@Inject(TenantDbService) private readonly db: TenantDbService) {}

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
}
