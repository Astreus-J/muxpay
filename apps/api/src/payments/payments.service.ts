import { Inject, Injectable } from "@nestjs/common";
import type { TenantContext } from "../auth/tenant-context.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { decodeCursor, toPage, type Page } from "../common/pagination.js";
import { TenantDbService } from "../database/tenant-db.js";
import type { Payment, Prisma } from "../generated/prisma/client.js";
import { toAmount } from "../ledger/amounts.js";
import type { BalancesView, ListPaymentsQuery, PaymentPostingsView, PaymentView, VaultBalancesView } from "./payment.dto.js";

export const presentPayment = (row: Payment): PaymentView => ({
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
    return toPage(rows, query.limit, presentPayment);
  }

  async get(context: TenantContext, id: string): Promise<PaymentView> {
    const row = await this.db.forTenant(context).payment.findUnique({ where: { id } });
    if (row === null) throw notFound("Payment");
    return presentPayment(row);
  }

  /** The journals that book a payment and their postings, in the order they were written. */
  async postings(context: TenantContext, paymentId: string): Promise<PaymentPostingsView> {
    const db = this.db.forTenant(context);
    if ((await db.payment.findUnique({ where: { id: paymentId }, select: { id: true } })) === null) throw notFound("Payment");
    const rows = await db.posting.findMany({
      where: { journal: { paymentId } },
      orderBy: { id: "asc" },
      include: {
        journal: { select: { id: true, kind: true, createdAt: true } },
        account: { select: { id: true, type: true, vaultId: true, customerId: true } },
      },
    });
    const journals = new Map<string, PaymentPostingsView["journals"][number]>();
    for (const row of rows) {
      const journal = journals.get(row.journal.id) ?? {
        id: row.journal.id,
        kind: row.journal.kind as PaymentPostingsView["journals"][number]["kind"],
        createdAt: row.journal.createdAt.toISOString(),
        postings: [],
      };
      journal.postings.push({ id: row.id.toString(), account: row.account, assetId: row.assetId, amount: toAmount(row.amount).toString() });
      journals.set(journal.id, journal);
    }
    // Journal ids are UUIDv7, so sorting by id is creation order.
    return { paymentId, journals: [...journals.values()].sort((x, y) => (x.id < y.id ? -1 : 1)) };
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

  /**
   * What a vault holds per asset according to the subledger, split into what is credited to customers and what is
   * still unattributed, and what has left it (I-09). Money that arrived without a known destination is part of the total (it is in the vault) and is
   * never left out. The chain balance is the truth; reconciliation (P-04) compares the two.
   */
  async vaultBalances(context: TenantContext, vaultId: string): Promise<VaultBalancesView> {
    const db = this.db.forTenant(context);
    if ((await db.vault.findUnique({ where: { id: vaultId }, select: { id: true } })) === null) throw notFound("Vault");
    const sumsOf = async (type: "vault_holdings" | "unattributed" | "vault_outflows" | "reversal_payable"): Promise<Map<string, bigint>> => {
      const rows = await db.posting.groupBy({ by: ["assetId"], where: { account: { type, vaultId } }, _sum: { amount: true } });
      return new Map(rows.map((row) => [row.assetId, row._sum.amount === null ? 0n : toAmount(row._sum.amount)]));
    };
    const [holdings, unattributed, outflows, payable] = [
      await sumsOf("vault_holdings"),
      await sumsOf("unattributed"),
      await sumsOf("vault_outflows"),
      await sumsOf("reversal_payable"),
    ];
    const assets = [...new Set([...holdings.keys(), ...unattributed.keys(), ...outflows.keys(), ...payable.keys()])].sort();
    return {
      vaultId,
      assets: assets.map((assetId) => {
        const total = holdings.get(assetId) ?? 0n;
        // The unattributed account is a credit, stored negative, like a customer's.
        const waiting = -(unattributed.get(assetId) ?? 0n);
        // What left the vault (I-09) lowers the total and not what customers were credited: they are the same people.
        const left = outflows.get(assetId) ?? 0n;
        // What reversals owe back to payers (P-05): still in the vault, credited to no one, until the refund leaves.
        const owed = -(payable.get(assetId) ?? 0n);
        return {
          assetId,
          total: total.toString(),
          attributed: (total + left - waiting - owed).toString(),
          unattributed: waiting.toString(),
          owedBack: owed.toString(),
          outflows: left.toString(),
        };
      }),
    };
  }
}
