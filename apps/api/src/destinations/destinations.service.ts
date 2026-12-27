import { Inject, Injectable } from "@nestjs/common";
import { encodeWAddress } from "@muxpay/stellar";
import type { TenantContext } from "../auth/tenant-context.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { pageArgs, toPage, type Page } from "../common/pagination.js";
import { PrismaService } from "../database/prisma.service.js";
import { TenantDbService } from "../database/tenant-db.js";
import type { Destination } from "../generated/prisma/client.js";
import type { CreateDestinationInput, DestinationView, ListDestinationsQuery } from "./destination.dto.js";

/** The mux id is `numeric(20,0)`: Prisma hands it back as a Decimal, and `BigInt(String(...))` reads it without losing digits. */
const muxIdOf = (value: unknown): bigint => BigInt(String(value));

const present = (row: Destination): DestinationView => ({
  id: row.id,
  customerId: row.customerId,
  vaultId: row.vaultId,
  muxId: muxIdOf(row.muxId).toString(),
  wAddress: row.wAddress,
  label: row.label,
  createdAt: row.createdAt.toISOString(),
});

/** Postgres `check_violation` on the counter: the allocation went past the last mux id. */
const isCounterExhausted = (err: unknown): boolean => err instanceof Error && err.message.includes("vault_mux_counters_next_id_range");

@Injectable()
export class DestinationsService {
  constructor(
    @Inject(TenantDbService) private readonly db: TenantDbService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  /**
   * Gives a customer a destination on a vault: the next mux id of the vault and the `W...` address it makes with the vault
   * (ADR-0008). The id is taken with `allocate_mux_id()` in the same transaction that inserts the destination, so two
   * requests never get the same id, and a request that fails gives its id back rather than leaving a hole.
   *
   * The customer and the vault are read through the tenant-scoped client first: another tenant's id is a 404, as for every
   * other route. The composite foreign keys of `destinations` are the second fence.
   */
  async create(ctx: TenantContext, input: CreateDestinationInput): Promise<DestinationView> {
    const tenantDb = this.db.forTenant(ctx);
    const [customer, vault] = await Promise.all([
      tenantDb.customer.findUnique({ where: { id: input.customerId }, select: { id: true } }),
      tenantDb.vault.findUnique({ where: { id: input.vaultId }, select: { id: true, contractId: true, status: true } }),
    ]);
    if (customer === null) throw new AppException(404, ErrorCode.NotFound, "Customer not found.");
    if (vault === null) throw new AppException(404, ErrorCode.NotFound, "Vault not found.");
    if (vault.status !== "verified") {
      // The indexer follows only verified vaults: a payment to this address would never be seen.
      throw new AppException(422, ErrorCode.VaultNotVerified, "The vault is not verified, so payments to its addresses would not be seen.");
    }

    try {
      const row = await this.prisma.$transaction(async (tx) => {
        const [allocated] = await tx.$queryRaw<{ id: unknown }[]>`SELECT allocate_mux_id(${vault.id}::uuid) AS id`;
        if (allocated === undefined) throw new Error("allocate_mux_id returned nothing");
        const muxId = muxIdOf(allocated.id);
        return tx.destination.create({
          data: {
            tenantId: ctx.tenantId,
            customerId: customer.id,
            vaultId: vault.id,
            muxId: muxId.toString(),
            wAddress: encodeWAddress(vault.contractId, muxId),
            ...(input.label === undefined ? {} : { label: input.label }),
          },
        });
      });
      return present(row);
    } catch (err) {
      if (isCounterExhausted(err)) throw new AppException(409, ErrorCode.Conflict, "The vault has no mux ids left.");
      throw err;
    }
  }

  async get(ctx: TenantContext, id: string): Promise<DestinationView> {
    const row = await this.db.forTenant(ctx).destination.findUnique({ where: { id } });
    if (row === null) throw new AppException(404, ErrorCode.NotFound, "Destination not found.");
    return present(row);
  }

  async list(ctx: TenantContext, query: ListDestinationsQuery): Promise<Page<DestinationView>> {
    const { limit, cursor, customerId, vaultId } = query;
    const page = pageArgs({ limit, ...(cursor === undefined ? {} : { cursor }) });
    const filters = { ...(customerId === undefined ? {} : { customerId }), ...(vaultId === undefined ? {} : { vaultId }) };
    const rows = await this.db.forTenant(ctx).destination.findMany({ ...page, where: { ...page.where, ...filters } });
    return toPage(rows, limit, present);
  }
}
