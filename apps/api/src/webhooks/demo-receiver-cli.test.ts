import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_DEMO_RECEIVER_PORT } from "./demo-receiver.js";
import { loadSecret, parseCli, parsePort } from "./demo-receiver-cli.js";

describe("the webhook receiver CLI arguments", () => {
  it("leaves every option at its default when none is given", () => {
    expect(parseCli([])).toEqual({ port: undefined, tamper: false, secretFile: undefined, help: false });
  });

  it("reads every option", () => {
    expect(parseCli(["--port", "4100", "--tamper", "--secret-file", "secret.txt", "--help"])).toEqual({
      port: "4100",
      tamper: true,
      secretFile: "secret.txt",
      help: true,
    });
    expect(parseCli(["-h"]).help).toBe(true);
  });

  it("refuses unknown options and positional arguments", () => {
    expect(() => parseCli(["--secret", "whsec_x"])).toThrow();
    expect(() => parseCli(["4100"])).toThrow();
  });

  it("accepts ports from 0 to 65535 and uses the documented default without one", () => {
    expect(parsePort(undefined)).toBe(DEFAULT_DEMO_RECEIVER_PORT);
    expect(parsePort("0")).toBe(0);
    expect(parsePort("65535")).toBe(65_535);
  });

  it.each(["", "-1", "1.5", "65536", "1e3", " 80", "http"])("refuses %j as a port", (raw) => {
    expect(() => parsePort(raw)).toThrow(/--port must be a whole number from 0 to 65535/);
  });
});

describe("the webhook receiver CLI secret", () => {
  let directory: string;
  let file: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "muxpay-receiver-"));
    file = join(directory, "secret");
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("comes from the environment, and is required", () => {
    expect(loadSecret(undefined, { MUXPAY_WEBHOOK_SECRET: "whsec_env" })).toBe("whsec_env");
    expect(() => loadSecret(undefined, {})).toThrow(/Set MUXPAY_WEBHOOK_SECRET or pass --secret-file/);
    expect(() => loadSecret(undefined, { MUXPAY_WEBHOOK_SECRET: "" })).toThrow(/Set MUXPAY_WEBHOOK_SECRET or pass --secret-file/);
  });

  it("is read from the file, without surrounding whitespace, before the environment", () => {
    writeFileSync(file, "  whsec_file\n");
    expect(loadSecret(file, { MUXPAY_WEBHOOK_SECRET: "whsec_env" })).toBe("whsec_file");
  });

  it("refuses an empty or missing file instead of falling back to the environment", () => {
    writeFileSync(file, " \n");
    expect(() => loadSecret(file, { MUXPAY_WEBHOOK_SECRET: "whsec_env" })).toThrow(/secret file is empty/);
    expect(() => loadSecret(join(directory, "missing"), { MUXPAY_WEBHOOK_SECRET: "whsec_env" })).toThrow(/ENOENT/);
  });
});
