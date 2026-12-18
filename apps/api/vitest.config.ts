import { defineProject } from "vitest/config";

export default defineProject({
  test: { name: "@muxpay/api", include: ["src/**/*.test.ts"], environment: "node" },
});
