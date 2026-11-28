import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/**
 * Vitest configuration for the wagvobot unit-test suite.
 *
 * The suite is hermetic: it never starts the daemon, never binds the
 * configured port and leaves no process behind.
 *
 * The coverage denominator is fixed by `coverage.include`: every first-party
 * file under `src/` is always part of the report, whether or not a test
 * imports it, so the denominator cannot silently shrink. Vitest 5 has no
 * `coverage.all` option any more - `coverage.include` alone already pulls in
 * untested matching files.
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    globals: false,
    coverage: {
      provider: "v8",
      reportsDirectory: "coverage",
      reporter: ["text", "html", "lcov"],
      include: ["src/**/*.ts", "src/**/*.tsx"],
      exclude: [
        "**/node_modules/**",
        "**/dist/**",
        "**/coverage/**",
        "src/components/ui/**",
        "src/index.css",
        "scripts/**",
        "**/*.test.ts",
        "**/*.test.tsx",
      ],
      thresholds: {
        statements: 90,
        branches: 90,
        functions: 90,
        lines: 90,
      },
    },
  },
});
