import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/integration/**/*.rls.test.ts"],
    testTimeout: 30_000,
    clearMocks: true,
    restoreMocks: true
  }
});
