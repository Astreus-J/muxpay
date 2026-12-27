import { defineConfig } from "vitest/config";
import { coverage, testTags } from "./packages/config/src/vitest-preset.ts";

// One run for the whole repository. Each app and package declares its project in its own vitest.config.ts;
// tags and coverage are defined once, here, so run tests from the root (see docs/development/conventions.md).
export default defineConfig(({ mode }) => ({
  test: {
    projects: ["apps/*/vitest.config.ts", "packages/*/vitest.config.ts", "scripts/demo/vitest.config.ts", "scripts/site/vitest.config.ts"],
    tags: testTags(mode),
    coverage,
  },
}));
