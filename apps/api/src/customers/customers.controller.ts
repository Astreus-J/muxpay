import { Body, Controller, Get, Inject, Param, Patch, Post, Query } from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Tenant } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import { PageQueryDto, type Page } from "../common/pagination.js";
import { CreateCustomerDto, CustomerDto, CustomerIdParams, CustomerPageDto, UpdateCustomerDto, type CustomerView } from "./customer.dto.js";
import { CustomersService } from "./customers.service.js";

@ApiTags("customers")
@Controller("customers")
export class CustomersController {
  constructor(@Inject(CustomersService) private readonly customers: CustomersService) {}

  @Post()
  @ApiOperation({ summary: "Create a customer" })
  @ApiCreatedResponse({ type: CustomerDto })
  create(@Tenant() context: TenantContext, @Body() body: CreateCustomerDto): Promise<CustomerView> {
    return this.customers.create(context, body);
  }

  @Get()
  @ApiOperation({ summary: "List customers, oldest first" })
  @ApiOkResponse({ type: CustomerPageDto })
  list(@Tenant() context: TenantContext, @Query() query: PageQueryDto): Promise<Page<CustomerView>> {
    return this.customers.list(context, query);
  }

  @Get(":id")
  @ApiOperation({ summary: "Read a customer" })
  @ApiOkResponse({ type: CustomerDto })
  get(@Tenant() context: TenantContext, @Param() params: CustomerIdParams): Promise<CustomerView> {
    return this.customers.get(context, params.id);
  }

  @Patch(":id")
  @ApiOperation({ summary: "Update a customer" })
  @ApiOkResponse({ type: CustomerDto })
  update(@Tenant() context: TenantContext, @Param() params: CustomerIdParams, @Body() body: UpdateCustomerDto): Promise<CustomerView> {
    return this.customers.update(context, params.id, body);
  }
}
