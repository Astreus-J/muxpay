import { defineProject } from "vitest/config";

export default defineProject({
  test: { name: "@muxpay/shared", include: ["src/**/*.test.ts"], environment: "node" },
});
