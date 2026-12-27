import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Rewrites docs/api/openapi.json by running the OpenAPI test with UPDATE_OPENAPI=1.
const root = fileURLToPath(new URL("..", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));

const result = spawnSync(process.execPath, [vitest, "run", "--project", "@muxpay/api", "src/openapi.test.ts"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, UPDATE_OPENAPI: "1" },
});
process.exitCode = result.status ?? 1;
