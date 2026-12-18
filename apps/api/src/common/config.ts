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
  /** Secret mixed into API key hashes. Losing or changing it invalidates every key. */
  API_KEY_PEPPER: z.string().min(32),
});

const refined = schema.refine((env) => env.NODE_ENV !== "production" || !env.API_KEY_PEPPER.includes("change-me"), {
  path: ["API_KEY_PEPPER"],
  message: "placeholder value in production",
});

export type AppConfig = z.infer<typeof schema>;

/**
 * Parses the environment. A failure names the offending variables but never
 * their values, because DATABASE_URL and REDIS_URL can carry passwords.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = refined.safeParse(env);
  if (result.success) return result.data;
  const names = [...new Set(result.error.issues.map((issue) => issue.path.join(".")))];
  throw new Error(`Invalid or missing environment variables: ${names.join(", ")}`);
}
