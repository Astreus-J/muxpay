import { z } from "zod";

/**
 * Minimal runtime configuration needed by the bootstrap (B-01).
 * F-08 extends this schema and adds `.env.example`; keep names stable.
 */
const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
});

export type AppConfig = z.infer<typeof schema>;

/**
 * Parses the environment. A failure names the offending variables but never
 * their values, because DATABASE_URL and REDIS_URL can carry passwords.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = schema.safeParse(env);
  if (result.success) return result.data;
  const names = [...new Set(result.error.issues.map((issue) => issue.path.join(".")))];
  throw new Error(`Invalid or missing environment variables: ${names.join(", ")}`);
}
