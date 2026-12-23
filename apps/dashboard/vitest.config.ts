import { fileURLToPath } from "node:url";
import { defineProject } from "vitest/config";

/** The SDK resolves to its TypeScript source in tests, as in the other apps. */
const sdk = fileURLToPath(new URL("../../packages/sdk/src/index.ts", import.meta.url));

export default defineProject({
  resolve: { alias: { "@muxpay/sdk": sdk } },
  test: {
    name: "@muxpay/dashboard",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    environment: "jsdom",
    setupFiles: ["./src/testing/setup.ts"],
  },
});
