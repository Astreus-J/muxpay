// Sends the three testnet payments of the demo and prints the evidence (issue DM-01).
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runDemo } from "./cli.ts";

process.exitCode = await runDemo({
  argv: process.argv.slice(2),
  env: process.env,
  root: resolve(dirname(fileURLToPath(import.meta.url)), "../.."),
  /* eslint-disable no-console -- the output is the interface of this command */
  io: { out: (line) => console.log(line), err: (line) => console.error(line) },
  /* eslint-enable no-console */
});
