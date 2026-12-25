import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Tenant } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import { ApiCommonErrors, ApiNotFoundProblem, responseHeaders } from "../common/api-docs.js";
import type { Page } from "../common/pagination.js";
import {
  BalancesDto,
  BalancesParams,
  ListPaymentsQueryDto,
  PaymentDto,
  PaymentIdParams,
  PaymentPageDto,
  PaymentPostingsDto,
  type BalancesView,
  type PaymentPostingsView,
  type PaymentView,
  type VaultBalancesView,
  VaultBalancesDto,
  VaultBalancesParams,
} from "./payment.dto.js";
import { PaymentsService } from "./payments.service.js";

@ApiTags("payments")
@ApiCommonErrors()
@Controller("payments")
export class PaymentsController {
  constructor(@Inject(PaymentsService) private readonly payments: PaymentsService) {}

  @Get()
  @ApiOperation({
    operationId: "listPayments",
    summary: "List payments, oldest first, with optional filters",
    description:
      "Filters combine with AND and keep working across pages. `from` is inclusive and `to` is exclusive on occurredAt; both take ISO 8601 times with a timezone, and from must be before to. Payments are ordered by id, oldest first.",
  })
  @ApiOkResponse({ description: "One page of payments matching the filters.", type: PaymentPageDto, headers: responseHeaders() })
  list(@Tenant() context: TenantContext, @Query() query: ListPaymentsQueryDto): Promise<Page<PaymentView>> {
    return this.payments.list(context, query);
  }

  @Get(":id")
  @ApiOperation({
    operationId: "getPayment",
    summary: "Read a payment, with its chain evidence",
    description: "Reads a payment of the caller's tenant. An unknown id or another tenant's id answers 404 not_found.",
  })
  @ApiOkResponse({ description: "The payment, with txHash, ledger and eventId.", type: PaymentDto, headers: responseHeaders() })
  @ApiNotFoundProblem("Payment not found (`not_found`).")
  get(@Tenant() context: TenantContext, @Param() params: PaymentIdParams): Promise<PaymentView> {
    return this.payments.get(context, params.id);
  }

  @Get(":id/postings")
  @ApiOperation({
    operationId: "getPaymentPostings",
    summary: "Read the ledger postings that book a payment",
    description:
      "The journals of the payment, oldest first: the payment's own journal, and the reversal or adjustment journals that came after it. Each posting names its account and carries a signed amount (positive debits the account, negative credits it); the postings of a journal add up to zero. An unknown id or another tenant's id answers 404 not_found.",
  })
  @ApiOkResponse({ description: "The payment's journals and their postings.", type: PaymentPostingsDto, headers: responseHeaders() })
  @ApiNotFoundProblem("Payment not found (`not_found`).")
  postings(@Tenant() context: TenantContext, @Param() params: PaymentIdParams): Promise<PaymentPostingsView> {
    return this.payments.postings(context, params.id);
  }
}

@ApiTags("customers")
@ApiCommonErrors()
@Controller("customers")
export class CustomerBalancesController {
  constructor(@Inject(PaymentsService) private readonly payments: PaymentsService) {}

  @Get(":id/balances")
  @ApiOperation({
    operationId: "getCustomerBalances",
    summary: "What a customer holds per asset, from the ledger",
    description:
      "One entry per asset the customer has been credited in, read from the ledger postings. Unattributed payments are not included. An unknown or another tenant's customer answers 404 not_found.",
  })
  @ApiOkResponse({ description: "The customer's attributed balances.", type: BalancesDto, headers: responseHeaders() })
  @ApiNotFoundProblem("Customer not found (`not_found`).")
  balances(@Tenant() context: TenantContext, @Param() params: BalancesParams): Promise<BalancesView> {
    return this.payments.balances(context, params.id);
  }
}

@ApiTags("vaults")
@ApiCommonErrors()
@Controller("vaults")
export class VaultBalancesController {
  constructor(@Inject(PaymentsService) private readonly payments: PaymentsService) {}

  @Get(":id/balances")
  @ApiOperation({
    operationId: "getVaultBalances",
    summary: "What a vault holds per asset, with the unattributed part shown apart",
    description:
      "One entry per asset the vault has received. `total` is what the subledger says the vault holds, after what left it; `unattributed` is the part that arrived without a known destination and waits for an owner; `attributed` is what customers were credited; `outflows` is what left the vault with no customer behind it (sweeps, withdrawals, burns and clawbacks), so `total = attributed + unattributed - outflows`. An unknown or another tenant's vault answers 404 not_found.",
  })
  @ApiOkResponse({ description: "The vault's holdings per asset.", type: VaultBalancesDto, headers: responseHeaders() })
  @ApiNotFoundProblem("Vault not found (`not_found`).")
  balances(@Tenant() context: TenantContext, @Param() params: VaultBalancesParams): Promise<VaultBalancesView> {
    return this.payments.vaultBalances(context, params.id);
  }
}
