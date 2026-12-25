import { z } from "zod";

export const apiKeyScopeSchema = z.enum(["read", "write", "admin"]);

/** The key that made the request: enough for a client to tell what it may do, never the secret or its hash. */
export const currentApiKeySchema = z.object({
  id: z.uuid(),
  scopes: z.array(apiKeyScopeSchema).describe("What the key may do: `read` for GET, `write` for changes, `admin` for operator routes."),
});

export type ApiKeyScope = z.infer<typeof apiKeyScopeSchema>;
export type CurrentApiKey = z.infer<typeof currentApiKeySchema>;
