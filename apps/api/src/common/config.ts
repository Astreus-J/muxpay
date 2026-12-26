import { NETWORKS } from "@muxpay/stellar";
import { z } from "zod";

/** Placeholders shipped in `.env.example`. A value that contains this marker is refused in production. */
const PLACEHOLDER = "change-me";

/** Network passphrases, as `Networks.TESTNET` and `Networks.PUBLIC` in `@stellar/stellar-sdk`: the presets of `@muxpay/stellar`. */
export const NETWORK_PASSPHRASES = { testnet: NETWORKS.testnet.passphrase, mainnet: NETWORKS.mainnet.passphrase } as const;

/** Public testnet RPC, used when STELLAR_RPC_URLS is unset on testnet. Mainnet has no default. */
export const TESTNET_RPC_URL = NETWORKS.testnet.defaultRpcUrl ?? "";

/** RPC `getEvents` accepts 1 to 10,000 events per page (VF-15). */
const MAX_PAGE_LIMIT = 10_000;
/** Below this, the indexer would poll the RPC in a busy loop. */
const MIN_POLL_INTERVAL_MS = 100;
/** 32 bytes in standard base64: 43 characters and one `=` of padding. */
const BASE64_32_BYTES = /^[A-Za-z0-9+/]{43}=$/;
const WASM_HASH = /^[0-9a-f]{64}$/;

/** "true" or "false" only, so a typo such as "ture" fails instead of reading as false. */
const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

/** A comma-separated variable, trimmed, without empty items. */
const list = z.string().transform((value) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0),
);

const perMinute = z.coerce.number().int().min(1).max(1_000_000);

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  /** Secret mixed into API key hashes. Losing or changing it invalidates every key. */
  API_KEY_PEPPER: z.string().min(32),
  /** Encrypts webhook secrets at rest. Losing it makes them unrecoverable. */
  APP_ENCRYPTION_KEY: z.string().regex(BASE64_32_BYTES),
  STELLAR_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  /** Comma-separated; the first one is the primary. */
  STELLAR_RPC_URLS: list.pipe(z.array(z.url({ protocol: /^https?$/ })).min(1)).optional(),
  STELLAR_NETWORK_PASSPHRASE: z.string().min(1).optional(),
  INDEXER_START_LEDGER: z.coerce.number().int().positive().optional(),
  INDEXER_POLL_INTERVAL_MS: z.coerce.number().int().min(MIN_POLL_INTERVAL_MS).default(2000),
  INDEXER_PAGE_LIMIT: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(1000),
  /** Indexer lag above this many ledgers makes readiness report `degraded` (monitoring.md: warn above 20). */
  INDEXER_LAG_DEGRADED_LEDGERS: z.coerce.number().int().min(0).max(1_000_000).default(20),
  /** A cursor that has not advanced for this long makes readiness report `degraded`, whatever the last lag was. */
  INDEXER_STALE_AFTER_SECONDS: z.coerce.number().int().min(1).max(86_400).default(120),
  /** Port of the internal metrics listener (I-08). Unset: no listener. Never the public `PORT`. */
  METRICS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  /** Interface of the metrics listener. Loopback by default; widen it only on a private network. */
  METRICS_HOST: z.string().min(1).default("127.0.0.1"),
  /** Reconciliation: a difference while the indexer is behind the chain by at most this many ledgers is `in_flight`, not a mismatch (P-04). */
  RECONCILIATION_TOLERANCE_LEDGERS: z.coerce.number().int().min(0).max(1000).default(5),
  /** Allow-list of vault Wasm hashes for vault registration. */
  MUXPAY_VAULT_WASM_HASHES: list.pipe(z.array(z.string().regex(WASM_HASH))).default([]),
  /** Development only: register vaults whose Wasm hash is not in the allow-list. */
  ALLOW_UNVERIFIED_VAULTS: flag,
  /** Development only: deliver webhooks to private and loopback addresses. */
  WEBHOOK_ALLOW_PRIVATE_TARGETS: flag,
  /** Webhook deliveries in flight at once in one worker process. */
  WEBHOOK_DELIVERY_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(10),
  /** How long the previous webhook secret is also signed after a rotation, in seconds. 0 disables the overlap. */
  WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS: z.coerce.number().int().min(0).max(2_592_000).default(86_400),
  /** How often the worker reads Postgres for deliveries that are due (new ones, and any the queue lost). */
  WEBHOOK_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(250).max(300_000).default(5000),
  /** Requests per minute (api-security.md). Starting points, to be measured. */
  RATE_LIMIT_KEY_PER_MINUTE: perMinute.default(120),
  RATE_LIMIT_IP_PER_MINUTE: perMinute.default(600),
  /** Key and endpoint management routes, on top of the per-key limit. */
  RATE_LIMIT_STRICT_PER_MINUTE: perMinute.default(10),
});

type ParsedEnv = z.infer<typeof schema>;

/** What every process reads: the parsed environment with the network defaults resolved. */
export type AppConfig = Omit<ParsedEnv, "STELLAR_RPC_URLS" | "STELLAR_NETWORK_PASSPHRASE"> & {
  STELLAR_RPC_URLS: string[];
  STELLAR_NETWORK_PASSPHRASE: string;
};

const isPlaceholderKey = (base64: string): boolean => Buffer.from(base64, "base64").toString("latin1").includes(PLACEHOLDER);

/** Rules that span variables. Each issue names a variable, never its value. */
function checkRules(env: ParsedEnv, ctx: z.RefinementCtx): void {
  const fail = (path: keyof ParsedEnv, message: string): void => ctx.addIssue({ code: "custom", path: [path], message });

  if (env.STELLAR_NETWORK === "mainnet" && env.STELLAR_RPC_URLS === undefined) fail("STELLAR_RPC_URLS", "required on mainnet");
  const passphrase = env.STELLAR_NETWORK_PASSPHRASE;
  if (passphrase !== undefined && passphrase !== NETWORK_PASSPHRASES[env.STELLAR_NETWORK]) {
    fail("STELLAR_NETWORK_PASSPHRASE", "does not match STELLAR_NETWORK");
  }
  if (env.METRICS_PORT !== undefined && env.METRICS_PORT === env.PORT) fail("METRICS_PORT", "must differ from PORT: metrics are not public");
  if (env.NODE_ENV !== "production") return;
  if (env.API_KEY_PEPPER.includes(PLACEHOLDER)) fail("API_KEY_PEPPER", "placeholder value in production");
  if (isPlaceholderKey(env.APP_ENCRYPTION_KEY)) fail("APP_ENCRYPTION_KEY", "placeholder value in production");
  if (env.ALLOW_UNVERIFIED_VAULTS) fail("ALLOW_UNVERIFIED_VAULTS", "development only");
  if (env.WEBHOOK_ALLOW_PRIVATE_TARGETS) fail("WEBHOOK_ALLOW_PRIVATE_TARGETS", "development only");
}

function resolveNetworkDefaults(env: ParsedEnv): AppConfig {
  return {
    ...env,
    STELLAR_RPC_URLS: env.STELLAR_RPC_URLS ?? [TESTNET_RPC_URL],
    STELLAR_NETWORK_PASSPHRASE: NETWORK_PASSPHRASES[env.STELLAR_NETWORK],
  };
}

const appConfig = schema.superRefine(checkRules).transform(resolveNetworkDefaults);

/** An empty variable (`INDEXER_START_LEDGER=`) counts as unset: `.env.example` and compose leave some empty. */
function withoutEmptyValues(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== ""));
}

/**
 * Parses the environment. A failure names the offending variables but never
 * their values, because DATABASE_URL and REDIS_URL can carry passwords.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = appConfig.safeParse(withoutEmptyValues(env));
  if (result.success) return result.data;
  const names = [...new Set(result.error.issues.map((issue) => issue.path.join(".")))];
  throw new Error(`Invalid or missing environment variables: ${names.join(", ")}`);
}
