import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    // Property tests use fixed seeds; keep runs deterministic and sequential per file.
    testTimeout: 20_000,
  },
});
