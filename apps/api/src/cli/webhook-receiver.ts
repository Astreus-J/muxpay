import { DEFAULT_DEMO_RECEIVER_PORT, DemoWebhookReceiver, TAMPER_OFF_PATH, TAMPER_ON_PATH, formatTamperState } from "../webhooks/demo-receiver.js";
import { loadSecret, parseCli, parsePort, type CliArguments } from "../webhooks/demo-receiver-cli.js";

const USAGE = `Usage: MUXPAY_WEBHOOK_SECRET=<whsec_...> node dist/cli/webhook-receiver.js [--port <n>] [--tamper] [--secret-file <path>]

Local webhook receiver for the demo (DM-02). It binds to 127.0.0.1 only, verifies MuxPay-Signature
over the raw request body with the shared helper and prints ACCEPTED / REJECTED lines.

Environment:
  MUXPAY_WEBHOOK_SECRET   signing secret returned once by POST /v1/webhook-endpoints (never printed)
Options:
  --port <n>              loopback port to listen on (default ${DEFAULT_DEMO_RECEIVER_PORT}; 0 picks a free port)
  --tamper                start with the tamper switch on (alters every body before verification)
  --secret-file <path>    read the signing secret from a file instead of the environment
  -h, --help              show this help

Tamper switch while running (POST only, loopback):
  curl -X POST http://127.0.0.1:<port>${TAMPER_ON_PATH}
  curl -X POST http://127.0.0.1:<port>${TAMPER_OFF_PATH}

The API and worker need WEBHOOK_ALLOW_PRIVATE_TARGETS=true (development only) to register and deliver
to this loopback URL.`;

async function main(): Promise<number> {
  let args: CliArguments;
  try {
    args = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid arguments.");
    console.error(`\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }

  let port: number;
  let secret: string;
  try {
    port = parsePort(args.port);
    secret = loadSecret(args.secretFile, process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid arguments.");
    return 2;
  }

  const receiver = new DemoWebhookReceiver({
    secret,
    port,
    tamper: args.tamper,
    onOutput: (line) => console.log(line),
  });
  const started = await receiver.start();
  console.log(`MuxPay demo webhook receiver listening on ${started.url}`);
  console.log("Register this URL as a webhook endpoint; the API and worker need WEBHOOK_ALLOW_PRIVATE_TARGETS=true (development only).");
  console.log(formatTamperState(receiver.tamper));
  console.log(`Tamper switch: POST ${TAMPER_ON_PATH} or ${TAMPER_OFF_PATH} on this address.`);

  const signal = await new Promise<string>((resolve) => {
    process.once("SIGINT", () => resolve("SIGINT"));
    process.once("SIGTERM", () => resolve("SIGTERM"));
  });
  await receiver.stop();
  console.log(`Receiver stopped (${signal}).`);
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "The webhook receiver failed.");
  process.exitCode = 1;
}
