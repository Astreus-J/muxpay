import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { DEFAULT_DEMO_RECEIVER_PORT } from "./demo-receiver.js";

/** Argument and secret handling of `cli/webhook-receiver.ts`, kept apart because that file runs when it is imported. */
export interface CliArguments {
  readonly port: string | undefined;
  readonly tamper: boolean;
  readonly secretFile: string | undefined;
  readonly help: boolean;
}

export function parseCli(argv: string[]): CliArguments {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string" },
      tamper: { type: "boolean" },
      "secret-file": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
  });
  return { port: values.port, tamper: values.tamper ?? false, secretFile: values["secret-file"], help: values.help ?? false };
}

export function parsePort(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_DEMO_RECEIVER_PORT;
  if (!/^\d+$/.test(raw)) throw new RangeError("--port must be a whole number from 0 to 65535.");
  const port = Number(raw);
  if (port > 65_535) throw new RangeError("--port must be a whole number from 0 to 65535.");
  return port;
}

export function loadSecret(secretFile: string | undefined, env: NodeJS.ProcessEnv): string {
  if (secretFile !== undefined) {
    const secret = readFileSync(secretFile, "utf8").trim();
    if (secret.length === 0) throw new RangeError("The webhook secret file is empty.");
    return secret;
  }
  const secret = env.MUXPAY_WEBHOOK_SECRET;
  if (secret === undefined || secret.length === 0) {
    throw new RangeError("Set MUXPAY_WEBHOOK_SECRET or pass --secret-file <path> with the endpoint's signing secret.");
  }
  return secret;
}
