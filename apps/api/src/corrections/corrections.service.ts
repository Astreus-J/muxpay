import { Inject, Injectable } from "@nestjs/common";
import type { TenantContext } from "../auth/tenant-context.js";
import { recordAudit } from "../audit/audit.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { PrismaService } from "../database/prisma.service.js";
import { TenantDbService } from "../database/tenant-db.js";
import type { Payment } from "../generated/prisma/client.js";
import { toAmount } from "../ledger/amounts.js";
import { InsufficientBalanceError, postAdjustment, postReversal } from "../ledger/correction-posting.js";
import { presentPayment } from "../payments/payments.service.js";
import type { PaymentView } from "../payments/payment.dto.js";
import { assertTransition, InvalidPaymentTransitionError } from "../payments/payment-status.js";
import { enqueuePaymentEvents } from "../webhooks/outbox.js";
import type { AdjustmentView, AssignPaymentInput, CreateAdjustmentInput, ReversePaymentInput } from "./correction.dto.js";

const notFound = (what: string): AppException => new AppException(404, ErrorCode.NotFound, `${what} not found.`);

/** A correction that would take more than an account holds is a conflict with the books as they are, not a bad request. */
const insufficient = (err: InsufficientBalanceError): AppException =>
  new AppException(409, ErrorCode.Conflict, `The ${err.account.type} account holds ${err.available} and the correction needs ${err.needed}.`);

/**
 * Manual corrections of the ledger (P-05, ADR-0015). Nothing is edited: a reversal and an adjustment are journals
 * that add to the history, so what was booked stays readable and the balances move by the compensating amount.
 * Every correction writes its audit row in the same transaction, so there is never a correction without its trail.
 */
@Injectable()
export class CorrectionsService {
  constructor(
    @Inject(TenantDbService) private readonly db: TenantDbService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  /**
   * Reverses a payment: the payment becomes `reversed` (final), a reversal journal cancels its payment journal, a
   * `payment.reversed` event is queued and the action is audited, all in one transaction. The payment row is locked
   * first, so two reversals of one payment run one after the other and the second finds it reversed (409).
   */
  async reverse(ctx: TenantContext, paymentId: string, input: ReversePaymentInput, ip: string | null): Promise<PaymentView> {
    // The tenant fence: another tenant's payment is a 404 before anything is locked.
    if ((await this.db.forTenant(ctx).payment.findUnique({ where: { id: paymentId }, select: { id: true } })) === null) throw notFound("Payment");
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId}::uuid AND tenant_id = ${ctx.tenantId}::uuid FOR UPDATE`;
        const payment = await tx.payment.findFirstOrThrow({ where: { id: paymentId, tenantId: ctx.tenantId } });
        assertTransition(payment.status, "reversed");
        const amount = toAmount(payment.amount);
        const updated = await tx.payment.update({ where: { id: payment.id }, data: { status: "reversed" } });
        await postReversal(tx, {
          tenantId: ctx.tenantId,
          paymentId,
          vaultId: payment.vaultId,
          assetId: payment.assetId,
          amount,
          customerId: payment.customerId,
        });
        await enqueuePaymentEvents(tx, [announcementOf(updated, amount, "reversed")]);
        await recordAudit(tx, {
          tenantId: ctx.tenantId,
          actorKeyId: ctx.keyId,
          action: "payment.reversed",
          resourceType: "payment",
          resourceId: paymentId,
          ip,
          details: {
            reason: input.reason,
            previousStatus: payment.status,
            amount: amount.toString(),
            assetId: payment.assetId,
            customerId: payment.customerId,
          },
        });
        return updated;
      });
      return presentPayment(row);
    } catch (err) {
      if (err instanceof InvalidPaymentTransitionError) throw new AppException(409, ErrorCode.Conflict, "The payment is already reversed.");
      if (err instanceof InsufficientBalanceError) throw insufficient(err);
      throw err;
    }
  }

  /**
   * Gives an unattributed payment to a customer (P-07): the payment becomes `confirmed` with that customer, an `adjustment`
   * journal moves the amount from the vault's unattributed pool to the customer, a `payment.confirmed` event is queued (the
   * payment was never announced as confirmed) and the action is audited, all in one transaction. The payment row is locked
   * first, so two assignments, or an assignment and a reversal, run one after the other and the second finds the payment
   * no longer unattributed (409). The pool is checked like for any adjustment, so assigning never overdraws it.
   *
   * The payment keeps no destination: nobody paid to one of the customer's addresses, which is why it was unattributed.
   */
  async assign(ctx: TenantContext, paymentId: string, input: AssignPaymentInput, ip: string | null): Promise<PaymentView> {
    const tenantDb = this.db.forTenant(ctx);
    if ((await tenantDb.payment.findUnique({ where: { id: paymentId }, select: { id: true } })) === null) throw notFound("Payment");
    if ((await tenantDb.customer.findUnique({ where: { id: input.customerId }, select: { id: true } })) === null) throw notFound("Customer");
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId}::uuid AND tenant_id = ${ctx.tenantId}::uuid FOR UPDATE`;
        const payment = await tx.payment.findFirstOrThrow({ where: { id: paymentId, tenantId: ctx.tenantId } });
        assertTransition(payment.status, "confirmed");
        const amount = toAmount(payment.amount);
        const updated = await tx.payment.update({ where: { id: payment.id }, data: { status: "confirmed", customerId: input.customerId } });
        const journalId = await postAdjustment(tx, {
          tenantId: ctx.tenantId,
          vaultId: payment.vaultId,
          assetId: payment.assetId,
          customerId: input.customerId,
          amount,
          direction: "credit_customer",
        });
        await enqueuePaymentEvents(tx, [announcementOf(updated, amount, "confirmed")]);
        await recordAudit(tx, {
          tenantId: ctx.tenantId,
          actorKeyId: ctx.keyId,
          action: "payment.assigned",
          resourceType: "payment",
          resourceId: paymentId,
          ip,
          details: { reason: input.reason, customerId: input.customerId, amount: amount.toString(), assetId: payment.assetId, journalId },
        });
        return updated;
      });
      return presentPayment(row);
    } catch (err) {
      if (err instanceof InvalidPaymentTransitionError) throw new AppException(409, ErrorCode.Conflict, "Only an unattributed payment can be assigned.");
      if (err instanceof InsufficientBalanceError) throw insufficient(err);
      throw err;
    }
  }

  /**
   * Moves money between a vault's unattributed pool and a customer, with the reason on record. The vault holdings do not
   * change: no money entered or left the vault. The vault, the customer and the asset must be the caller's and the vault must hold the asset.
   */
  async adjust(ctx: TenantContext, input: CreateAdjustmentInput, ip: string | null): Promise<AdjustmentView> {
    const tenantDb = this.db.forTenant(ctx);
    const [customer, vault] = await Promise.all([
      tenantDb.customer.findUnique({ where: { id: input.customerId }, select: { id: true } }),
      tenantDb.vault.findUnique({
        where: { id: input.vaultId },
        select: { id: true, assets: { where: { assetId: input.assetId }, select: { assetId: true } } },
      }),
    ]);
    if (customer === null) throw notFound("Customer");
    if (vault === null) throw notFound("Vault");
    if (vault.assets.length === 0) throw notFound("Asset");

    try {
      return await this.prisma.$transaction(async (tx) => {
        const journalId = await postAdjustment(tx, { tenantId: ctx.tenantId, ...input, amount: BigInt(input.amount) });
        await recordAudit(tx, {
          tenantId: ctx.tenantId,
          actorKeyId: ctx.keyId,
          action: "ledger.adjusted",
          resourceType: "journal",
          resourceId: journalId,
          ip,
          details: {
            reason: input.reason,
            vaultId: input.vaultId,
            assetId: input.assetId,
            customerId: input.customerId,
            amount: input.amount,
            direction: input.direction,
          },
        });
        const journal = await tx.journal.findUniqueOrThrow({ where: { id: journalId }, select: { createdAt: true } });
        return { id: journalId, ...input, createdAt: journal.createdAt.toISOString() };
      });
    } catch (err) {
      if (err instanceof InsufficientBalanceError) throw insufficient(err);
      throw err;
    }
  }
}

/** What the outbox needs of a payment whose status was just changed: the row as it is now, with its amount as a bigint. */
function announcementOf(row: Payment, amount: bigint, status: "confirmed" | "reversed") {
  return {
    paymentId: row.id,
    tenantId: row.tenantId,
    status,
    customerId: row.customerId,
    destinationId: row.destinationId,
    vaultId: row.vaultId,
    assetId: row.assetId,
    amount,
    from: row.fromAddress,
    txHash: row.txHash,
    ledger: row.ledger,
    eventId: row.eventId,
    occurredAt: row.occurredAt,
  };
}
