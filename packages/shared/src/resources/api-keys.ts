import { z } from "zod";

export const apiKeyScopeSchema = z.enum(["read", "write", "admin"]);

/** The key that made the request: enough for a client to tell what it may do, never the secret or its hash. */
export const currentApiKeySchema = z.object({
  id: z.uuid(),
  scopes: z.array(apiKeyScopeSchema).describe("What the key may do: `read` for GET, `write` for changes, `admin` for operator routes."),
});

export type ApiKeyScope = z.infer<typeof apiKeyScopeSchema>;
export type CurrentApiKey = z.infer<typeof currentApiKeySchema>;

/** Most days a key may be created for: a key with no end is not offered through the API. */
export const MAX_API_KEY_LIFETIME_DAYS = 365;

export const createApiKeySchema = z.object({
  scopes: z
    .array(apiKeyScopeSchema)
    .min(1)
    .refine((list) => new Set(list).size === list.length, { message: "Scopes must not repeat." })
    .describe("What the new key may do. Scopes do not imply each other: a key that reads and writes has both."),
  expiresInDays: z
    .number()
    .int()
    .min(1)
    .max(MAX_API_KEY_LIFETIME_DAYS)
    .optional()
    .describe(`Days until the key stops working, 1 to ${MAX_API_KEY_LIFETIME_DAYS}. Omit for a key that does not expire.`),
});

/** A key as the management routes list it: never the secret or its hash. The prefix is the public part, enough to tell keys apart. */
export const apiKeySchema = z.object({
  id: z.uuid(),
  prefix: z
    .string()
    .regex(/^[a-f0-9]{12}$/)
    .describe("The public part of the key (`mpk_<prefix>_...`), never enough to use it."),
  scopes: z.array(apiKeyScopeSchema),
  status: z.enum(["active", "revoked", "expired"]),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable().describe("Updated at most once a minute."),
  expiresAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});

export const createdApiKeySchema = apiKeySchema.extend({
  key: z.string().describe("The full API key, shown only in this response. It is not stored and cannot be read again."),
});

export const apiKeyListSchema = z.object({
  data: z.array(apiKeySchema).describe("Keys of the caller's tenant, oldest first, revoked and expired ones included."),
});

export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;
export type ApiKey = z.infer<typeof apiKeySchema>;
export type CreatedApiKey = z.infer<typeof createdApiKeySchema>;
export type ApiKeyList = z.infer<typeof apiKeyListSchema>;
