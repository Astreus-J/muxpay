// The resilience beats of the demo: unattributed transfers, indexer restart, replay, a second tenant (issue DM-03).
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runResilience } from "./cli.ts";

process.exitCode = await runResilience({
  argv: process.argv.slice(2),
  env: process.env,
  root: resolve(dirname(fileURLToPath(import.meta.url)), "../.."),
  /* eslint-disable no-console -- the output is the interface of this command */
  io: { out: (line) => console.log(line), err: (line) => console.error(line) },
  /* eslint-enable no-console */
});
