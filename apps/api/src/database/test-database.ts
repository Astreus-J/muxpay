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
