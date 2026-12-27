import { fileURLToPath } from "node:url";
import { defineProject } from "vitest/config";

/** Workspace libraries resolve to their TypeScript source in tests, so an edit never meets a stale `dist`. */
const source = (name: string): string => fileURLToPath(new URL(`../../packages/${name}/src/index.ts`, import.meta.url));

export default defineProject({
  resolve: { alias: { "@muxpay/shared": source("shared"), "@muxpay/stellar": source("stellar"), "@muxpay/sdk": source("sdk") } },
  test: {
    name: "@muxpay/api",
    include: ["src/**/*.test.ts"],
    environment: "node",
    // A hook that creates or drops a database waits for Postgres, and a full run starts one worker per file: the 10 s default
    // timed out in `beforeAll` and `afterAll` under load (seen in I-05 and in the RL-03 rehearsal) with nothing wrong in the test.
    hookTimeout: 60_000,
  },
});
