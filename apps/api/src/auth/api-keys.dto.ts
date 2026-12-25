import { currentApiKeySchema } from "@muxpay/shared";
import type { CurrentApiKey } from "@muxpay/shared";
import { createZodDto } from "nestjs-zod";

export type CurrentApiKeyView = CurrentApiKey;

export class CurrentApiKeyDto extends createZodDto(currentApiKeySchema) {}
