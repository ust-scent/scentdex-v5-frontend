import { defineConfig } from "@playwright/test";

/**
 * Pure unit tests (no browser, no dev server): bigint order / fill maths.
 * Run with `npm run test:unit`.
 */
export default defineConfig({
  testDir: "tests/unit",
  timeout: 30_000,
  reporter: [["list"]],
});
