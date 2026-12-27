import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "../generated/prisma/client.js";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "../../prisma/migrations");

/** Database tests need a server. Locally they skip without DATABASE_URL; CI must never skip them. */
export const databaseUrl = process.env["DATABASE_URL"];
export const shouldRunDatabaseTests = databaseUrl !== undefined;
if (!shouldRunDatabaseTests && process.env["CI"] === "true") {
  throw new Error("DATABASE_URL is required in CI: database tests must not be skipped");
}

export interface TestDatabase {
  pool: pg.Pool;
  prisma: PrismaClient;
  /** Connection string of this throwaway database, for tests that open their own connections. */
  url: string;
  drop(): Promise<void>;
}

/** Creates an empty database on the server in DATABASE_URL and applies every migration, in order. */
export async function createTestDatabase(): Promise<TestDatabase> {
  if (databaseUrl === undefined) throw new Error("DATABASE_URL is not set");
  const name = `muxpay_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 60 });
  for (const dir of readdirSync(MIGRATIONS)
    .filter((entry) => /^\d+_/.test(entry))
    .sort()) {
    await pool.query(readFileSync(join(MIGRATIONS, dir, "migration.sql"), "utf8"));
  }
  // For mutation checks only (scripts/check-idempotency-constraints.mjs): one statement that breaks the schema on purpose, to
  // prove that a test notices. It is refused in CI, where a broken schema would only hide a real failure.
  const mutation = process.env["MUXPAY_TEST_SCHEMA_MUTATION"];
  if (mutation !== undefined && mutation !== "") {
    if (process.env["CI"] === "true") throw new Error("MUXPAY_TEST_SCHEMA_MUTATION must not be set in CI");
    await pool.query(mutation);
  }
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });

  return {
    pool,
    prisma,
    url: url.toString(),
    async drop() {
      await prisma.$disconnect();
      await pool.end();
      const cleanup = new pg.Client({ connectionString: databaseUrl });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await cleanup.end();
    },
  };
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Syntactically valid identifiers (the database checks shape, not the checksum). Distinct per seed. */
export function fakeStrkey(prefix: "C" | "W", seed: number): string {
  const length = prefix === "C" ? 55 : 68;
  let out = "";
  for (let block = 0; out.length < length; block++) {
    for (const byte of createHash("sha256").update(`${prefix}:${seed}:${block}`).digest()) out += BASE32[byte % 32];
  }
  return prefix + out.slice(0, length);
}

export const fakeWasmHash = (seed: number): string => seed.toString(16).padStart(64, "0");

/** The Postgres error an operation raises, as code + constraint, or undefined when it succeeds. */
export async function failure(work: Promise<unknown>): Promise<{ code?: string; constraint?: string; message: string } | undefined> {
  try {
    await work;
    return undefined;
  } catch (err) {
    const e = err as { code?: string; constraint?: string; message: string };
    return { ...(e.code === undefined ? {} : { code: e.code }), ...(e.constraint === undefined ? {} : { constraint: e.constraint }), message: e.message };
  }
}

/**
 * Empties every table, keeping the schema, so a test file can share one database and still start each test clean.
 * Truncating is far cheaper than creating and migrating a database. The append-only triggers of the ledger also guard
 * TRUNCATE, so the session switches to `replica`, which skips them; that needs a role allowed to set it, such as the
 * superuser of docker-compose and of CI.
 */
export async function resetDatabase(db: TestDatabase): Promise<void> {
  const client = await db.pool.connect();
  try {
    await client.query("SET session_replication_role = replica");
    const { rows } = await client.query<{ name: string }>(
      `SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`,
    );
    await client.query(`TRUNCATE ${rows.map((row) => row.name).join(", ")} RESTART IDENTITY CASCADE`);
  } finally {
    // If RESET fails too (a role that may not set the parameter), release(error) destroys the connection instead of
    // leaking it, which would make `pool.end()` in `drop()` wait forever.
    await client.query("RESET session_replication_role").then(
      () => client.release(),
      (error: Error) => client.release(error),
    );
  }
}
