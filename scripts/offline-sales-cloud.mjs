/**
 * The built Worker app on a disposable database, for scripts/test-offline-sales-browser.ts only.
 * Gives the app the bindings Cloudflare would give it. A production configuration insists on
 * PostgreSQL, so the API runs as development here; the pages come from a second, production copy.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { rolldown } from "rolldown";

if (process.env.SERAMET_E2E !== "true" || process.env.CI !== "true")
  throw new Error("Disposable local acceptance only");
const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8"));
if (!/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)) throw new Error("Disposable tenant required");

const file = resolve(".seramet/offline-sales/database.mjs");
const bundle = await rolldown({
  input: "src/server/database/local-development-database.ts",
  platform: "node",
  resolve: { alias: { "@": resolve("src") } },
});
await bundle.write({ file, format: "esm", codeSplitting: false });
await bundle.close();
const { createLocalDevelopmentDatabase } = await import(file);

globalThis.__env__ = {
  SERAMET_DB: createLocalDevelopmentDatabase(),
  SERAMET_ENVIRONMENT: "development",
  SERAMET_PUBLIC_ORIGIN: process.env.SERAMET_PUBLIC_ORIGIN,
  HYBRID_OFFLINE_SALES_BRANCHES: `${fixture.tenantId}:${fixture.firstBranchId}`,
};
await import(resolve(".output/server/index.mjs"));
