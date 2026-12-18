import { Inject, Injectable } from "@nestjs/common";
import type { TenantContext } from "../auth/tenant-context.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { decodeCursor, toPage, type Page } from "../common/pagination.js";
import { TenantDbService } from "../database/tenant-db.js";
import type { Payment, Prisma } from "../generated/prisma/client.js";
import { toAmount } from "../ledger/amounts.js";
import type { BalancesView, ListPaymentsQuery, PaymentView } from "./payment.dto.js";

const present = (row: Payment): PaymentView => ({
  id: row.id,
  status: row.status,
  customerId: row.customerId,
  destinationId: row.destinationId,
  vaultId: row.vaultId,
  assetId: row.assetId,
  amount: toAmount(row.amount).toString(),
  from: row.fromAddress,
  txHash: row.txHash,
  ledger: row.ledger,
  eventId: row.eventId,
  occurredAt: row.occurredAt.toISOString(),
});

const notFound = (what: string): AppException => new AppException(404, ErrorCode.NotFound, `${what} not found.`);

/** The filters as Prisma conditions. Absent filters add nothing (`exactOptionalPropertyTypes` forbids an explicit undefined). */
function filtersOf(query: ListPaymentsQuery): Prisma.PaymentWhereInput[] {
  const { customerId, status, assetId, vaultId, from, to, cursor } = query;
  const conditions: Prisma.PaymentWhereInput[] = [];
  if (customerId !== undefined) conditions.push({ customerId });
  if (status !== undefined) conditions.push({ status });
  if (assetId !== undefined) conditions.push({ assetId });
  if (vaultId !== undefined) conditions.push({ vaultId });
  if (from !== undefined) conditions.push({ occurredAt: { gte: new Date(from) } });
  if (to !== undefined) conditions.push({ occurredAt: { lt: new Date(to) } });
  if (cursor !== undefined) conditions.push({ id: { gt: decodeCursor(cursor) } });
  return conditions;
}

/** Reads of payments and of what the ledger says customers hold. Every query goes through the tenant fence. */
@Injectable()
export class PaymentsService {
  constructor(@Inject(TenantDbService) private readonly db: TenantDbService) {}

  async list(context: TenantContext, query: ListPaymentsQuery): Promise<Page<PaymentView>> {
    const rows = await this.db.forTenant(context).payment.findMany({
      where: { AND: filtersOf(query) },
      orderBy: { id: "asc" },
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, present);
  }

  async get(context: TenantContext, id: string): Promise<PaymentView> {
    const row = await this.db.forTenant(context).payment.findUnique({ where: { id } });
    if (row === null) throw notFound("Payment");
    return present(row);
  }

  /**
   * What a customer holds per asset, read from the ledger postings and not recomputed from payments. A customer
   * account is credited (stored negative) by each payment attributed to it, so the balance is the negated sum.
   */
  async balances(context: TenantContext, customerId: string): Promise<BalancesView> {
    const db = this.db.forTenant(context);
    if ((await db.customer.findUnique({ where: { id: customerId }, select: { id: true } })) === null) throw notFound("Customer");
    const sums = await db.posting.groupBy({
      by: ["assetId"],
      where: { account: { type: "customer", customerId } },
      _sum: { amount: true },
      orderBy: { assetId: "asc" },
    });
    return {
      customerId,
      balances: sums.map((row) => ({ assetId: row.assetId, amount: (-(row._sum.amount === null ? 0n : toAmount(row._sum.amount))).toString() })),
    };
  }
}
