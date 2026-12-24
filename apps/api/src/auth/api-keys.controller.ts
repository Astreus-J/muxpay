import { Controller, Get } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { ApiCommonErrors, responseHeaders } from "../common/api-docs.js";
import { CurrentApiKeyDto, type CurrentApiKeyView } from "./api-keys.dto.js";
import { Tenant } from "./decorators.js";
import type { TenantContext } from "./tenant-context.js";

@ApiTags("api-keys")
@ApiCommonErrors()
@Controller("api-keys")
export class ApiKeysController {
  /** Answers from what the guard already resolved: no query, and never the secret, its prefix or its hash. */
  @Get("current")
  @ApiOperation({
    operationId: "getCurrentApiKey",
    summary: "Read the key that made the request",
    description:
      "Returns the id and the scopes of the API key in the `Authorization` header, so a client can tell what the key may do before using it. The read-only dashboard uses it to warn when a key that can write was pasted.",
  })
  @ApiOkResponse({ description: "The key's id and scopes.", type: CurrentApiKeyDto, headers: responseHeaders() })
  current(@Tenant() tenant: TenantContext): CurrentApiKeyView {
    return { id: tenant.keyId, scopes: [...tenant.scopes] };
  }
}
