import { describe, expect, it } from "vitest";
import {
  assertLoopback,
  createDatabaseSql,
  dropDatabaseSql,
  flushCommands,
  parseBalance,
  redisDatabase,
  redisUrlFor,
  respCommand,
  scratchDatabaseName,
  scratchDatabaseUrl,
} from "./e2e-infra.ts";

const NAME = "muxpay_e2e_0123456789abcdef";

describe("loopback only", () => {
  it.each(["postgresql://u:p@127.0.0.1:5432/muxpay", "postgresql://u:p@localhost/muxpay", "redis://[::1]:6379"])("accepts %s", (url) => {
    expect(() => assertLoopback(url, "X")).not.toThrow();
  });
  it.each(["postgresql://u:p@db.example.com/muxpay", "postgresql://u:p@10.0.0.5/muxpay", "redis://cache.internal:6379", "not a url"])("refuses %s", (url) => {
    expect(() => assertLoopback(url, "X")).toThrow();
  });
});

describe("scratch databases", () => {
  it("names are muxpay_e2e_ and 16 hex digits, nothing else", () => {
    expect(scratchDatabaseName("0123456789abcdef")).toBe(NAME);
    for (const bad of ["", "0123", "0123456789ABCDEF", "0123456789abcdef; x", "0123456789abcdefg"]) expect(() => scratchDatabaseName(bad)).toThrow();
  });

  it("the URL keeps the server and the login, changes the database and drops the query", () => {
    expect(scratchDatabaseUrl("postgresql://muxpay:s3cret@127.0.0.1:54332/muxpay?schema=public", NAME)).toBe(
      `postgresql://muxpay:s3cret@127.0.0.1:54332/${NAME}`,
    );
  });

  it("creates and removes only a scratch name, never the database the URL pointed at", () => {
    expect(createDatabaseSql(NAME)).toBe(`CREATE DATABASE "${NAME}"`);
    expect(dropDatabaseSql(NAME)).toBe(`DROP DATABASE IF EXISTS "${NAME}" WITH (FORCE)`);
    for (const other of ["muxpay", "postgres", `${NAME}"; x`, "muxpay_e2e_"]) {
      expect(() => dropDatabaseSql(other)).toThrow();
      expect(() => createDatabaseSql(other)).toThrow();
      expect(() => scratchDatabaseUrl("postgresql://u:p@127.0.0.1/x", other)).toThrow();
    }
  });

  it("refuses a database server that is not on this machine", () => {
    expect(() => scratchDatabaseUrl("postgresql://u:p@db.example.com/x", NAME)).toThrow(/this machine/);
  });
});

describe("the Redis database of the run", () => {
  it("defaults to 15, accepts 1 to 15 and leaves 0 alone", () => {
    expect(redisDatabase(undefined)).toBe(15);
    expect(redisDatabase("")).toBe(15);
    expect(redisDatabase("7")).toBe(7);
    for (const bad of ["0", "16", "-1", "1.5", "x"]) expect(() => redisDatabase(bad)).toThrow(/E2E_REDIS_DB/);
  });

  it("builds the URL for the database and refuses another host or database 0", () => {
    expect(redisUrlFor("redis://127.0.0.1:56379", 15)).toBe("redis://127.0.0.1:56379/15");
    expect(() => redisUrlFor("redis://cache.internal:6379", 15)).toThrow(/this machine/);
    expect(() => redisUrlFor("redis://127.0.0.1:6379", 0)).toThrow(/database 0/);
  });

  it("flushes the chosen database, after logging in when there is a password", () => {
    expect(flushCommands("redis://127.0.0.1:6379/15")).toEqual(["*2\r\n$6\r\nSELECT\r\n$2\r\n15\r\n", "*1\r\n$7\r\nFLUSHDB\r\n"]);
    expect(flushCommands("redis://:pa%20ss@127.0.0.1:6379/3")[0]).toBe("*2\r\n$4\r\nAUTH\r\n$5\r\npa ss\r\n");
    expect(() => flushCommands("redis://127.0.0.1:6379/0")).toThrow(/E2E_REDIS_DB/);
    expect(() => flushCommands("redis://127.0.0.1:6379")).toThrow(/E2E_REDIS_DB/);
  });

  it("encodes a command with byte lengths, not character counts", () => {
    expect(respCommand(["SET", "é"])).toBe("*2\r\n$3\r\nSET\r\n$2\r\né\r\n");
  });
});

describe("parseBalance", () => {
  it("reads the quoted amount on the last line", () => {
    expect(parseBalance('warning: x\n"164195840"\n')).toBe(164_195_840n);
  });
  it.each(["", "error: nope", '"12.5"', "164195840"])("refuses %j", (output) => {
    expect(() => parseBalance(output)).toThrow(/did not print a balance/);
  });
});
