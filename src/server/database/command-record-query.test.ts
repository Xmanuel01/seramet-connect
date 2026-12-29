import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codeColumn, commandRecordQuery, OPEN, STATE } from "./command-record-query";
import { CODE_FIELDS } from "./command-records";
import {
  createMigratedTestDatabase,
  optionalIndexFile,
  type SqliteD1TestDatabase,
} from "./sqlite-test-adapter";

const migration = readFileSync(resolve(process.cwd(), "migrations", optionalIndexFile), "utf8");
const query = {
  tenantId: "t",
  ids: ["ORD-00001"],
  codes: ["QX12AB34"],
  since: "2026-12-28T09:00:00.000Z",
  closesFrom: "2026-12-24",
  closeDates: ["2026-10-01"],
  unusualCodes: { "payments:transactions": ["PTX-00003"] },
  lastNumbers: { "state:orders": ["ORD-00009"], "state:payments": ["PAY-00009"] },
};

let db: SqliteD1TestDatabase | undefined;
afterEach(() => {
  db?.close();
  db = undefined;
});

describe("the read behind an everyday command", () => {
  it("states its conditions exactly as the indexes do, or they would go unused", () => {
    expect(migration).toContain(`WHERE ${OPEN.slice(1, -1)};`);
    expect(migration).toContain(`WHERE ${STATE.slice(1, -1)};`);
    for (const { path } of CODE_FIELDS) expect(migration).toContain(`(${codeColumn(path)})`);
  });

  it("finds open, recent and coded records through those indexes", async () => {
    db = createMigratedTestDatabase();
    const { sql, binds } = commandRecordQuery(query, "entity_type, entity_id");
    const plan = await db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...binds)
      .all<{ detail: string }>();
    const steps = plan.results!.map((step) => step.detail).join("\n");
    for (const index of ["open", "recent", "provider_code", "customer_code", "app_order_code"])
      expect(steps).toContain(`idx_authoritative_records_${index}`);
    // Nothing goes through all of a restaurant's records, or all of one kind that grows: only the
    // small collections and the day closes are read by kind alone.
    expect(steps).not.toMatch(/SCAN (authoritative_records|r)\b/);
    expect(
      steps.match(/autoindex_authoritative_records_1 \(tenant_id=\? AND entity_type=\?\)/g),
    ).toHaveLength(2);
  });
});
