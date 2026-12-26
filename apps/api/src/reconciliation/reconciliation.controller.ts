import { Body, Controller, HttpCode, Inject, Post } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Tenant } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import {
  ApiCommonErrors,
  ApiConflictProblem,
  ApiIdempotencyKey,
  ApiNotFoundProblem,
  ApiProblemResponse,
  ApiServiceUnavailableProblem,
  IDEMPOTENT_REPLAYED_HEADER,
  responseHeaders,
} from "../common/api-docs.js";
import { StrictRateLimit } from "../rate-limit/rate-limit.js";
import { ReconciliationDto, RunReconciliationDto, type ReconciliationView } from "./reconciliation.dto.js";
import { ReconciliationService } from "./reconciliation.service.js";

@ApiTags("reconciliations")
@ApiCommonErrors()
@Controller("reconciliations")
export class ReconciliationController {
  constructor(@Inject(ReconciliationService) private readonly reconciliation: ReconciliationService) {}

  @Post()
  @StrictRateLimit()
  @HttpCode(200)
  @ApiOperation({
    operationId: "runReconciliation",
    summary: "Compare a vault's balance on chain with the books",
    description:
      "Reads the vault's balance of the asset from the chain and compares it with the subledger (`VAULT_HOLDINGS`). The books are read first, with the ledger the indexer had reached, and the chain after, at its latest ledger; the answer says both ledgers. While the indexer is behind the chain by no more than the tolerance a difference is `in_flight`, not a mismatch. A `mismatch` queues a `reconciliation.mismatch` webhook, once per chain ledger and difference. Nothing is stored besides that event. Counts against the strict rate limit, since each run asks the node. Accepts an optional Idempotency-Key: a replay answers with the stored result and does not ask the node again.",
  })
  @ApiIdempotencyKey()
  @ApiOkResponse({ description: "The comparison.", type: ReconciliationDto, headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER) })
  @ApiNotFoundProblem("The vault is not the caller's, or the asset is not registered (`not_found`).")
  @ApiConflictProblem("The same Idempotency-Key is still being processed (`conflict`).")
  @ApiProblemResponse(422, {
    description: "The vault does not hold the asset (`asset_not_supported`), or the Idempotency-Key was used with another request (`idempotency_key_reuse`).",
  })
  @ApiServiceUnavailableProblem("The Stellar node could not be reached (`service_unavailable`). Try again.")
  run(@Tenant() ctx: TenantContext, @Body() body: RunReconciliationDto): Promise<ReconciliationView> {
    return this.reconciliation.run(ctx, body);
  }
}
