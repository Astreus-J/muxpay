import { defineProject } from "vitest/config";

export default defineProject({
  test: { name: "@muxpay/config", include: ["src/**/*.test.ts"], environment: "node" },
});
