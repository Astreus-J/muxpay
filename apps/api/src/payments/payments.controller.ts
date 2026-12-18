import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Tenant } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import type { Page } from "../common/pagination.js";
import {
  BalancesDto,
  BalancesParams,
  ListPaymentsQueryDto,
  PaymentDto,
  PaymentIdParams,
  PaymentPageDto,
  type BalancesView,
  type PaymentView,
  type VaultBalancesView,
  VaultBalancesDto,
  VaultBalancesParams,
} from "./payment.dto.js";
import { PaymentsService } from "./payments.service.js";

@ApiTags("payments")
@Controller("payments")
export class PaymentsController {
  constructor(@Inject(PaymentsService) private readonly payments: PaymentsService) {}

  @Get()
  @ApiOperation({ summary: "List payments, oldest first, with optional filters" })
  @ApiOkResponse({ type: PaymentPageDto })
  list(@Tenant() context: TenantContext, @Query() query: ListPaymentsQueryDto): Promise<Page<PaymentView>> {
    return this.payments.list(context, query);
  }

  @Get(":id")
  @ApiOperation({ summary: "Read a payment, with its chain evidence" })
  @ApiOkResponse({ type: PaymentDto })
  get(@Tenant() context: TenantContext, @Param() params: PaymentIdParams): Promise<PaymentView> {
    return this.payments.get(context, params.id);
  }
}

@ApiTags("customers")
@Controller("customers")
export class CustomerBalancesController {
  constructor(@Inject(PaymentsService) private readonly payments: PaymentsService) {}

  @Get(":id/balances")
  @ApiOperation({ summary: "What a customer holds per asset, from the ledger" })
  @ApiOkResponse({ type: BalancesDto })
  balances(@Tenant() context: TenantContext, @Param() params: BalancesParams): Promise<BalancesView> {
    return this.payments.balances(context, params.id);
  }
}

@ApiTags("vaults")
@Controller("vaults")
export class VaultBalancesController {
  constructor(@Inject(PaymentsService) private readonly payments: PaymentsService) {}

  @Get(":id/balances")
  @ApiOperation({ summary: "What a vault holds per asset, with the unattributed part shown apart" })
  @ApiOkResponse({ type: VaultBalancesDto })
  balances(@Tenant() context: TenantContext, @Param() params: VaultBalancesParams): Promise<VaultBalancesView> {
    return this.payments.vaultBalances(context, params.id);
  }
}
