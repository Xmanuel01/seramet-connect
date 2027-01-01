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
  links: ["ORD-00001"],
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

  it("only fetches recent rows that mention a linked identifier, including literal SQL wildcards", async () => {
    db = createMigratedTestDatabase();
    const stamp = "2026-12-28T12:00:00.000Z";
    for (const tenant of ["t", "other"])
      await db
        .prepare(
          "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
        )
        .bind(tenant, tenant, tenant, tenant, stamp, stamp)
        .run();
    const insert = db.prepare(
      "INSERT INTO authoritative_records (tenant_id,entity_type,entity_id,payload_json,version,created_at,updated_at) VALUES (?,'state:auditEvents',?,?,1,?,?)",
    );
    const target = "ORD-%_!123";
    // One thousand same-day historical records should remain in storage, not cross the
    // database boundary on each command.
    await db
      .prepare(
        `
      WITH RECURSIVE history(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 1000
      )
      INSERT INTO authoritative_records
        (tenant_id,entity_type,entity_id,payload_json,version,created_at,updated_at)
      SELECT 't','state:auditEvents','history-' || n,
        '{"orderId":"HISTORY-' || n || '"}',1,?,? FROM history
    `,
      )
      .bind(stamp, stamp)
      .run();

    for (const [tenant, id, linked, date] of [
      ["t", "match", target, stamp],
      ["t", "wildcard", "ORD-xxY!123", stamp],
      ["t", "substring", target + "4", stamp],
      ["t", "unrelated", "ORD-OTHER", stamp],
      ["t", "too-old", target, "2026-12-27T12:00:00.000Z"],
      ["other", "other-tenant", target, stamp],
    ])
      await insert.bind(tenant, id, JSON.stringify({ orderId: linked }), date, date).run();
    const { sql, binds } = commandRecordQuery(
      { ...query, ids: [], links: [target], codes: [], lastNumbers: {}, unusualCodes: {} },
      "entity_type, entity_id",
    );
    const result = await db
      .prepare(sql)
      .bind(...binds)
      .all<{ entity_id: string }>();
    expect(result.results?.map((row) => row.entity_id)).toEqual(["match"]);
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
