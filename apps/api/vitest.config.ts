import { fileURLToPath } from "node:url";
import { defineProject } from "vitest/config";

/** Workspace libraries resolve to their TypeScript source in tests, so an edit never meets a stale `dist`. */
const source = (name: string): string => fileURLToPath(new URL(`../../packages/${name}/src/index.ts`, import.meta.url));

export default defineProject({
  resolve: { alias: { "@muxpay/shared": source("shared"), "@muxpay/stellar": source("stellar") } },
  test: { name: "@muxpay/api", include: ["src/**/*.test.ts"], environment: "node" },
});
