// Prepares the demo: tenant, vault, asset, customers and destinations (issue DM-01). Safe to run again.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runSetup } from "./cli.ts";

process.exitCode = await runSetup({
  argv: process.argv.slice(2),
  env: process.env,
  root: resolve(dirname(fileURLToPath(import.meta.url)), "../.."),
  /* eslint-disable no-console -- the output is the interface of this command */
  io: { out: (line) => console.log(line), err: (line) => console.error(line) },
  /* eslint-enable no-console */
});
