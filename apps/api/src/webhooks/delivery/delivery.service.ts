import { signWebhook, WEBHOOK_SIGNATURE_HEADER } from "@muxpay/shared";
import type { SecretBox } from "../../common/secret-box.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { webhookSecretContext } from "../webhook-endpoints.service.js";
import { decideOutcome, type AttemptOutcome } from "./delivery-outcome.js";
import type { WebhookHttp, WebhookResponse } from "./safe-http.js";

export interface DeliveryLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface DeliveryServiceOptions {
  prisma: PrismaClient;
  secrets: SecretBox;
  http: WebhookHttp;
  logger: DeliveryLogger;
  /** The clock; replaced in tests. */
  clock?: () => Date;
  /** [0, 1), for the jitter; replaced in tests. */
  random?: () => number;
  /** How long a claimed delivery belongs to the attempt that claimed it. Must exceed the timeout of one attempt. */
  leaseMs?: number;
}

export interface DueDelivery {
  id: string;
  attemptCount: number;
  nextAttemptAt: Date;
}

/** What `attempt` did, for the caller that schedules what comes next. */
export type AttemptReport =
  /** Not claimed: not pending, not due, or another attempt holds it. Nothing was sent. */
  | { readonly status: "skipped" }
  | { readonly status: "delivered"; readonly attemptNumber: number }
  | { readonly status: "retry"; readonly attemptNumber: number; readonly nextAttemptAt: Date }
  | { readonly status: "failed"; readonly attemptNumber: number; readonly reason: "exhausted" | "gone" | "endpoint_disabled" };

/** More than the 10 s an attempt can take, and the time to write its result. */
export const DEFAULT_LEASE_MS = 60_000;

const USER_AGENT = "MuxPay-Webhooks/1";

interface Claim {
  id: string;
  attempt_count: number;
  tenant_id: string;
  event_id: string;
  endpoint_id: string;
}

/**
 * One attempt to deliver one outbox row (W-05, ADR-0012). The Postgres rows are the truth about what is owed; this
 * is the only code that sends, and it never trusts a queue to say what is due.
 *
 *   1. **Claim.** One UPDATE takes a pending, due delivery: it counts the attempt and pushes `next_attempt_at` out by
 *      the lease. Whoever gets the row sends; a second worker, a repeated job or the reconciler finds it not due and
 *      does nothing. A worker that dies mid-send leaves the lease to run out, and the delivery is due again.
 *   2. **Send.** The stored envelope, byte for byte, signed with the endpoint's secret at the time of the attempt.
 *   3. **Record.** The attempt and the delivery's new state are written in one transaction, only if the delivery is
 *      still the one that was claimed.
 *
 * Delivery is at least once: a crash between 2 and 3 sends the same event again after the lease, under the same event id.
 */
export class WebhookDeliveryService {
  private readonly clock: () => Date;
  private readonly random: () => number;
  private readonly leaseMs: number;

  constructor(private readonly options: DeliveryServiceOptions) {
    this.clock = options.clock ?? ((): Date => new Date());
    this.random = options.random ?? Math.random;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  }

  /**
   * The pending deliveries that are due, oldest first: what a worker restarted with an empty queue has to pick up.
   * `after` is the last row of the previous page (keyset paging: the rows do not change while they are only listed).
   */
  async listDue(limit: number, after?: { nextAttemptAt: Date; id: string }): Promise<DueDelivery[]> {
    const rows = await this.options.prisma.webhookDelivery.findMany({
      where: {
        status: "pending",
        nextAttemptAt: { lte: this.clock() },
        ...(after === undefined ? {} : { OR: [{ nextAttemptAt: { gt: after.nextAttemptAt } }, { nextAttemptAt: after.nextAttemptAt, id: { gt: after.id } }] }),
      },
      orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
      take: limit,
      select: { id: true, attemptCount: true, nextAttemptAt: true },
    });
    // The database guarantees a date on every pending row (CHECK); the type does not know it.
    return rows.flatMap((row) => (row.nextAttemptAt === null ? [] : [{ id: row.id, attemptCount: row.attemptCount, nextAttemptAt: row.nextAttemptAt }]));
  }

  async attempt(deliveryId: string): Promise<AttemptReport> {
    const { prisma, logger } = this.options;
    const startedAt = this.clock();

    const claimed = await prisma.$queryRaw<Claim[]>`
      UPDATE webhook_deliveries
      SET attempt_count = attempt_count + 1, next_attempt_at = ${new Date(startedAt.getTime() + this.leaseMs)}
      WHERE id = ${deliveryId}::uuid AND status = 'pending' AND next_attempt_at <= ${startedAt}
      RETURNING id, attempt_count, tenant_id, event_id, endpoint_id`;
    const claim = claimed[0];
    if (claim === undefined) return { status: "skipped" };

    const attemptNumber = claim.attempt_count;
    const [event, endpoint] = await Promise.all([
      prisma.webhookEvent.findUniqueOrThrow({ where: { id: claim.event_id }, select: { id: true, payload: true } }),
      prisma.webhookEndpoint.findUniqueOrThrow({
        where: { id: claim.endpoint_id },
        select: {
          id: true,
          url: true,
          status: true,
          secretCiphertext: true,
          secretKeyId: true,
          previousSecretCiphertext: true,
          previousSecretKeyId: true,
          previousSecretExpiresAt: true,
        },
      }),
    ]);
    const logFields = { deliveryId, eventId: event.id, endpointId: endpoint.id, attempt: attemptNumber };

    // An endpoint disabled after its events were queued (by the tenant, or by a 410) keeps those deliveries; this is
    // where they end. Nothing is sent to an endpoint that is off.
    if (endpoint.status !== "active") {
      const error = "the endpoint is disabled, so nothing was sent";
      await this.record(claim, startedAt, { kind: "failed", error }, undefined, this.clock());
      logger.info({ ...logFields, outcome: "failed", reason: "endpoint_disabled" }, "webhook delivery dropped: endpoint disabled");
      return { status: "failed", attemptNumber, reason: "endpoint_disabled" };
    }

    const response = await this.send(claim.tenant_id, endpoint, event.id, event.payload, attemptNumber, startedAt);
    const outcome = decideOutcome(response, attemptNumber, this.random);
    const recordedAt = this.clock();
    await this.record(claim, startedAt, outcome, response, recordedAt);

    const host = hostOf(endpoint.url);
    const status = response.kind === "response" ? response.status : undefined;
    logger.info({ ...logFields, host, outcome: outcome.kind, status, durationMs: response.durationMs }, "webhook delivery attempted");
    switch (outcome.kind) {
      case "delivered":
        return { status: "delivered", attemptNumber };
      case "retry":
        return { status: "retry", attemptNumber, nextAttemptAt: new Date(recordedAt.getTime() + outcome.delayMs) };
      case "gone":
        logger.warn({ ...logFields, host }, "webhook endpoint answered 410 and was disabled");
        return { status: "failed", attemptNumber, reason: "gone" };
      case "failed":
        return { status: "failed", attemptNumber, reason: "exhausted" };
    }
  }

  private async send(
    tenantId: string,
    endpoint: {
      url: string;
      secretCiphertext: Uint8Array;
      secretKeyId: string;
      previousSecretCiphertext: Uint8Array | null;
      previousSecretKeyId: string | null;
      previousSecretExpiresAt: Date | null;
    },
    eventId: string,
    payload: unknown,
    attemptNumber: number,
    at: Date,
  ): Promise<WebhookResponse> {
    let secrets: string[];
    try {
      const context = webhookSecretContext(tenantId);
      secrets = [this.options.secrets.open({ keyId: endpoint.secretKeyId, ciphertext: Buffer.from(endpoint.secretCiphertext) }, context)];
      // W-08: during the rotation overlap the receiver may still hold the previous secret; sign with both. At the
      // expiry instant the old secret stops being accepted by MuxPay's side of the contract.
      if (endpoint.previousSecretCiphertext !== null) {
        if (endpoint.previousSecretKeyId === null || endpoint.previousSecretExpiresAt === null) {
          throw new Error("previous secret is incomplete");
        }
        if (endpoint.previousSecretExpiresAt.getTime() > at.getTime()) {
          secrets.push(this.options.secrets.open({ keyId: endpoint.previousSecretKeyId, ciphertext: Buffer.from(endpoint.previousSecretCiphertext) }, context));
        }
      }
    } catch {
      // Not the receiver's fault and not fixable by it: the encryption key is missing or wrong. Retrying leaves time to fix it.
      this.options.logger.error({ eventId, attempt: attemptNumber }, "webhook endpoint secret could not be opened");
      return { kind: "failure", reason: "connection_failed", message: "the endpoint's signing secret could not be opened", durationMs: 0 };
    }
    // The bytes that are signed are the bytes that are sent, and they are the same on every attempt of this event.
    const body = JSON.stringify(payload);
    return this.options.http.post({
      url: endpoint.url,
      body,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        [WEBHOOK_SIGNATURE_HEADER]: signWebhook(body, secrets, Math.floor(at.getTime() / 1000)),
        "MuxPay-Event-Id": eventId,
        "MuxPay-Delivery-Attempt": String(attemptNumber),
      },
    });
  }

  /** The attempt and the delivery's next state, together; the delivery is changed only if no other attempt took it over. */
  private async record(claim: Claim, attemptedAt: Date, outcome: AttemptOutcome, response: WebhookResponse | undefined, now: Date): Promise<void> {
    const attemptNumber = claim.attempt_count;
    const durationMs = response?.durationMs ?? 0;
    const statusCode = response?.kind === "response" ? response.status : null;
    const error = outcome.kind === "delivered" ? null : outcome.error;
    await this.options.prisma.$transaction(async (tx) => {
      await tx.webhookAttempt.create({
        data: { tenantId: claim.tenant_id, deliveryId: claim.id, attemptNumber, attemptedAt, statusCode, durationMs, error },
      });
      const base = { lastStatusCode: statusCode, lastError: error };
      const data =
        outcome.kind === "delivered"
          ? { ...base, status: "delivered" as const, deliveredAt: now, nextAttemptAt: null }
          : outcome.kind === "retry"
            ? { ...base, nextAttemptAt: new Date(now.getTime() + outcome.delayMs) }
            : { ...base, status: "failed" as const, nextAttemptAt: null };
      await tx.webhookDelivery.updateMany({ where: { id: claim.id, status: "pending", attemptCount: attemptNumber }, data });
      if (outcome.kind === "gone") {
        await tx.webhookEndpoint.updateMany({ where: { id: claim.endpoint_id, status: "active" }, data: { status: "disabled", disabledAt: now } });
      }
    });
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}
