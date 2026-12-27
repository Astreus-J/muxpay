// A live feed of the demo tenant's payments in the terminal (issue DM-05). Ctrl-C stops it.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runFeed } from "./cli.ts";

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());

process.exitCode = await runFeed({
  argv: process.argv.slice(2),
  env: process.env,
  root: resolve(dirname(fileURLToPath(import.meta.url)), "../.."),
  signal: stop.signal,
  /* eslint-disable no-console -- the output is the interface of this command */
  io: { out: (line) => console.log(line), err: (line) => console.error(line) },
  /* eslint-enable no-console */
});
