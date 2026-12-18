import { Inject, Injectable } from "@nestjs/common";
import type { TenantContext } from "../auth/tenant-context.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { pageArgs, toPage, type Page, type PageQuery } from "../common/pagination.js";
import { Prisma, type Customer } from "../generated/prisma/client.js";
import { TenantDbService } from "../database/tenant-db.js";
import type { CreateCustomerInput, CustomerView, UpdateCustomerInput } from "./customer.dto.js";

const present = (row: Customer): CustomerView => ({
  id: row.id,
  externalId: row.externalId,
  name: row.name,
  metadata: row.metadata as CustomerView["metadata"],
  createdAt: row.createdAt.toISOString(),
});

/** Prisma rejects an explicit `undefined` under exactOptionalPropertyTypes, so absent fields are dropped. */
const definedOnly = (fields: CreateCustomerInput | UpdateCustomerInput) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Prisma.CustomerUncheckedUpdateInput;

const customerNotFound = (): AppException => new AppException(404, ErrorCode.NotFound, "Customer not found.");

const isUniqueViolation = (err: unknown): boolean => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

@Injectable()
export class CustomersService {
  constructor(@Inject(TenantDbService) private readonly db: TenantDbService) {}

  async create(context: TenantContext, input: CreateCustomerInput): Promise<CustomerView> {
    const data = { ...definedOnly(input), tenantId: context.tenantId } as Prisma.CustomerUncheckedCreateInput;
    return present(await this.rejectDuplicateExternalId(this.db.forTenant(context).customer.create({ data })));
  }

  async get(context: TenantContext, id: string): Promise<CustomerView> {
    const row = await this.db.forTenant(context).customer.findUnique({ where: { id } });
    if (row === null) throw customerNotFound();
    return present(row);
  }

  async update(context: TenantContext, id: string, input: UpdateCustomerInput): Promise<CustomerView> {
    const update = this.db.forTenant(context).customer.update({ where: { id }, data: definedOnly(input) });
    // The tenant fence turns another tenant's id into "record not found", which the error filter maps to 404.
    return present(await this.rejectDuplicateExternalId(update));
  }

  async list(context: TenantContext, query: PageQuery): Promise<Page<CustomerView>> {
    const rows = await this.db.forTenant(context).customer.findMany(pageArgs(query));
    return toPage(rows, query.limit, present);
  }

  private async rejectDuplicateExternalId<T>(write: Promise<T>): Promise<T> {
    try {
      return await write;
    } catch (err) {
      if (isUniqueViolation(err)) throw new AppException(409, ErrorCode.Conflict, "A customer with this externalId already exists.");
      throw err;
    }
  }
}
