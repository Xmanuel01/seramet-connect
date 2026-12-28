import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["src/test/verify-command-records.ts"],
    include: ["src/**/*.test.ts"],
    // Performance suites belong exclusively to the opt-in load certification.
    exclude: ["src/**/*-load.test.ts"],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
});
