import { DemoError } from "./config.ts";

/**
 * The small, pure parts of what `e2e-run.ts` does to Postgres, Redis and the Stellar CLI. They are here so they can be tested:
 * a wrong database name or an unchecked host would remove or flush something that is not ours.
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** The wrapper creates, removes and flushes. It does that only on this machine. */
export function assertLoopback(url: string, what: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DemoError(`${what} is not a URL.`);
  }
  if (!LOOPBACK.has(parsed.hostname)) {
    throw new DemoError(
      `${what} points to ${parsed.hostname}: the end-to-end run creates and removes databases, so it only runs against a server on this machine.`,
    );
  }
  return parsed;
}

/** `muxpay_e2e_` and 16 hex digits: no quoting problem, and nothing a person would name a database. */
export const SCRATCH_DATABASE = /^muxpay_e2e_[0-9a-f]{16}$/;

export function scratchDatabaseName(randomHex: string): string {
  const name = `muxpay_e2e_${randomHex}`;
  if (!SCRATCH_DATABASE.test(name)) throw new DemoError("The scratch database name is not of the form muxpay_e2e_<16 hex digits>.");
  return name;
}

/** The same server and login as `adminUrl`, another database. */
export function scratchDatabaseUrl(adminUrl: string, name: string): string {
  if (!SCRATCH_DATABASE.test(name)) throw new DemoError("Refusing a database name that is not a scratch name.");
  const url = assertLoopback(adminUrl, "DATABASE_URL");
  url.pathname = `/${name}`;
  url.search = "";
  return url.toString();
}

export function createDatabaseSql(name: string): string {
  if (!SCRATCH_DATABASE.test(name)) throw new DemoError("Refusing to create a database that is not a scratch name.");
  return `CREATE DATABASE "${name}"`;
}

export function dropDatabaseSql(name: string): string {
  if (!SCRATCH_DATABASE.test(name)) throw new DemoError("Refusing to remove a database that is not a scratch name.");
  return `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`;
}

/** The Redis database of the run. Not 0, which is where an application keeps its own data by default. */
export function redisDatabase(value: string | undefined): number {
  const n = value === undefined || value === "" ? 15 : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 15) throw new DemoError("E2E_REDIS_DB must be a whole number from 1 to 15 (database 0 is left alone).");
  return n;
}

export function redisUrlFor(base: string, database: number): string {
  const url = assertLoopback(base, "REDIS_URL");
  if (database < 1) throw new DemoError("Refusing Redis database 0.");
  url.pathname = `/${database}`;
  return url.toString();
}

/** One Redis command in the wire format (RESP): `*<count>\r\n` then each argument as `$<bytes>\r\n<arg>\r\n`. */
export function respCommand(args: readonly string[]): string {
  return `*${args.length}\r\n${args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join("")}`;
}

/** What to send to empty the run's Redis database: log in if the URL has a password, pick the database, flush it. */
export function flushCommands(redisUrl: string): string[] {
  const url = assertLoopback(redisUrl, "REDIS_URL");
  const named = url.pathname.replace(/^\//, "");
  if (named === "")
    throw new DemoError("E2E_REDIS_DB: the URL to flush must name its database (redis://host:port/<1 to 15>), so nothing is flushed by default.");
  const database = redisDatabase(named);
  const commands: string[] = [];
  if (url.password !== "") {
    const password = decodeURIComponent(url.password);
    commands.push(respCommand(url.username === "" ? ["AUTH", password] : ["AUTH", decodeURIComponent(url.username), password]));
  }
  commands.push(respCommand(["SELECT", String(database)]), respCommand(["FLUSHDB"]));
  return commands;
}

/** `stellar contract invoke ... balance` prints the amount as a JSON string, for example `"164195840"`. */
export function parseBalance(output: string): bigint {
  const last = output.trim().split("\n").at(-1)?.trim() ?? "";
  const match = /^"(\d+)"$/.exec(last);
  if (match?.[1] === undefined) throw new DemoError(`The Stellar CLI did not print a balance (last line: ${last.slice(0, 80)}).`);
  return BigInt(match[1]);
}
