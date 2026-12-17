import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";
import tsConfigPaths from "vite-tsconfig-paths";
import { cloudflareBuildConfig } from "./src/server/cloudflare-build-config.ts";

export default defineConfig(({ command }) => ({
  cacheDir: ".vite-cache",
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    dedupe: [
      "react",
      "react-dom",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
      "@tanstack/react-query",
      "@tanstack/query-core",
    ],
  },
  optimizeDeps: {
    include: [
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
    ],
  },
  server: {
    host: "::",
    port: 8080,
    watch: {
      awaitWriteFinish: {
        stabilityThreshold: 1_000,
        pollInterval: 100,
      },
    },
  },
  plugins: [
    tailwindcss(),
    tsConfigPaths({ projects: ["./tsconfig.json"] }),
    tanstackStart({
      importProtection: {
        behavior: "error",
        client: {
          files: ["**/server/**"],
          specifiers: ["server-only"],
        },
      },
      // Keep the hardened SSR/API wrapper as the authoritative server entry.
      server: { entry: "server" },
    }),
    ...(command === "build"
      ? [
          nitro({
            defaultPreset: "cloudflare-module",
            cloudflare: {
              wrangler: cloudflareBuildConfig(process.env),
              // Durable Object classes the Worker must export (the realtime hub).
              exports: "./src/server/cloudflare-exports.ts",
            },
            plugins: ["./src/server/nitro-cloudflare-events.ts"],
            // workerd treats every named export of the entry as a handler, so shared helpers
            // must not be hoisted into it (newer rolldown does this unless the signature is strict).
            rolldownConfig: { preserveEntrySignatures: "strict" },
          }),
        ]
      : []),
    react(),
  ],
}));
