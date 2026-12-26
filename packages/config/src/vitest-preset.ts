import type { TestTagDefinition } from "vitest/config";
import type { CoverageOptions } from "vitest/node";

/** The Vitest mode that lets tests tagged `testnet` run: `vitest run --mode testnet` (`npm run test:testnet`). */
export const TESTNET_MODE = "testnet";

/** The Vitest mode that lets tests tagged `volume` run: `vitest run --mode volume` (`npm run test:volume`). */
export const VOLUME_MODE = "volume";

/**
 * The tags a test may carry. An untagged test is a unit test: no network, no database, no containers.
 * A tag that is not defined here fails the run (Vitest `strictTags`, on by default).
 */
export function testTags(mode: string): TestTagDefinition[] {
  return [
    {
      name: "integration",
      description: "Needs the Postgres server in DATABASE_URL (and Redis where used). Run with npm run test:integration.",
    },
    {
      name: "testnet",
      description: "Sends real transactions to Stellar testnet. Runs only with npm run test:testnet.",
      skip: mode !== TESTNET_MODE,
    },
    {
      name: "volume",
      description: "Measures throughput with thousands of synthetic events against Postgres and takes minutes. Runs only with npm run test:volume.",
      skip: mode !== VOLUME_MODE,
    },
  ];
}

/** Coverage is reported, never a merge gate (docs/development/conventions.md): no thresholds. */
export const coverage: CoverageOptions = {
  provider: "v8",
  reporter: ["text-summary", "html", "json-summary"],
  reportsDirectory: "coverage",
  include: ["apps/*/src/**/*.ts", "packages/*/src/**/*.ts"],
  exclude: ["**/*.test.ts", "**/src/generated/**"],
};
