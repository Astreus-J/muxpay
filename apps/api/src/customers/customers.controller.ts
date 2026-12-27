import { Body, Controller, Get, Inject, Param, Patch, Post, Query } from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Tenant } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import {
  ApiCommonErrors,
  ApiConflictProblem,
  ApiIdempotencyKey,
  ApiNotFoundProblem,
  ApiUnprocessableProblem,
  IDEMPOTENT_REPLAYED_HEADER,
  responseHeaders,
} from "../common/api-docs.js";
import { PageQueryDto, type Page } from "../common/pagination.js";
import { CreateCustomerDto, CustomerDto, CustomerIdParams, CustomerPageDto, UpdateCustomerDto, type CustomerView } from "./customer.dto.js";
import { CustomersService } from "./customers.service.js";

@ApiTags("customers")
@ApiCommonErrors()
@Controller("customers")
export class CustomersController {
  constructor(@Inject(CustomersService) private readonly customers: CustomersService) {}

  @Post()
  @ApiOperation({
    operationId: "createCustomer",
    summary: "Create a customer",
    description:
      "Creates a customer in the caller's tenant. Accepts an optional Idempotency-Key. A repeated externalId in the same tenant answers 409 conflict.",
  })
  @ApiIdempotencyKey()
  @ApiCreatedResponse({ description: "The customer was created.", type: CustomerDto, headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER) })
  @ApiConflictProblem("A customer with this externalId already exists, or the same Idempotency-Key is still being processed (`conflict`).")
  @ApiUnprocessableProblem()
  create(@Tenant() context: TenantContext, @Body() body: CreateCustomerDto): Promise<CustomerView> {
    return this.customers.create(context, body);
  }

  @Get()
  @ApiOperation({
    operationId: "listCustomers",
    summary: "List customers, oldest first",
    description:
      "Lists customers in the caller's tenant by id (UUIDv7, creation order), with cursor pagination. The cursor is opaque; a malformed cursor answers 400 bad_request.",
  })
  @ApiOkResponse({ description: "One page of customers.", type: CustomerPageDto, headers: responseHeaders() })
  list(@Tenant() context: TenantContext, @Query() query: PageQueryDto): Promise<Page<CustomerView>> {
    return this.customers.list(context, query);
  }

  @Get(":id")
  @ApiOperation({
    operationId: "getCustomer",
    summary: "Read a customer",
    description: "Reads a customer of the caller's tenant. An unknown id or another tenant's id answers 404 not_found.",
  })
  @ApiOkResponse({ description: "The customer.", type: CustomerDto, headers: responseHeaders() })
  @ApiNotFoundProblem("Customer not found (`not_found`).")
  get(@Tenant() context: TenantContext, @Param() params: CustomerIdParams): Promise<CustomerView> {
    return this.customers.get(context, params.id);
  }

  @Patch(":id")
  @ApiOperation({
    operationId: "updateCustomer",
    summary: "Update a customer",
    description:
      "Replaces the fields named in the body: `null` clears externalId or name, metadata is replaced as a whole, and at least one field is required. Accepts an optional Idempotency-Key. A repeated externalId answers 409 conflict.",
  })
  @ApiIdempotencyKey()
  @ApiOkResponse({ description: "The updated customer.", type: CustomerDto, headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER) })
  @ApiNotFoundProblem("Customer not found (`not_found`).")
  @ApiConflictProblem("A customer with this externalId already exists, or the same Idempotency-Key is still being processed (`conflict`).")
  @ApiUnprocessableProblem()
  update(@Tenant() context: TenantContext, @Param() params: CustomerIdParams, @Body() body: UpdateCustomerDto): Promise<CustomerView> {
    return this.customers.update(context, params.id, body);
  }
}
