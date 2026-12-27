import { defineProject } from "vitest/config";

export default defineProject({
  test: { name: "@muxpay/stellar", include: ["src/**/*.test.ts"], environment: "node" },
});
