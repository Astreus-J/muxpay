import { apiKeyListSchema, apiKeySchema, createApiKeySchema, createdApiKeySchema, currentApiKeySchema } from "@muxpay/shared";
import type { ApiKey, ApiKeyList, CreateApiKeyInput, CreatedApiKey, CurrentApiKey } from "@muxpay/shared";
import { createZodDto } from "nestjs-zod";

export type CurrentApiKeyView = CurrentApiKey;
export type ApiKeyView = ApiKey;
export type ApiKeyListView = ApiKeyList;
/** Returned once, by creation: the key itself. */
export type CreatedApiKeyView = CreatedApiKey;
export type CreateApiKeyBody = CreateApiKeyInput;

export class CurrentApiKeyDto extends createZodDto(currentApiKeySchema) {}
export class CreateApiKeyDto extends createZodDto(createApiKeySchema) {}
export class ApiKeyDto extends createZodDto(apiKeySchema) {}
export class CreatedApiKeyDto extends createZodDto(createdApiKeySchema) {}
export class ApiKeyListDto extends createZodDto(apiKeyListSchema) {}
