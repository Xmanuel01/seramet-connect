import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { ensureStandardUnits, knownUnitScale, knownUnitScaleSql } from "./standard-units";

let db: SqliteD1TestDatabase;
const tenantId = "units-tenant";

beforeEach(async () => {
  db = createMigratedTestDatabase();
  const stamp = new Date().toISOString();
  await db
    .prepare(
      "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
    )
    .bind(tenantId, tenantId, tenantId, tenantId, stamp, stamp)
    .run();
});
afterEach(() => db.close());

async function units() {
  return (
    (
      await db
        .prepare(
          "SELECT code,dimension,base_scale_numerator n,base_scale_denominator d FROM unit_definitions WHERE tenant_id=? ORDER BY code",
        )
        .bind(tenantId)
        .all<{ code: string; dimension: string; n: number; d: number }>()
    ).results ?? []
  );
}
async function addUnit(code: string, dimension: string, n = 1, d = 1) {
  await db
    .prepare(
      "INSERT INTO unit_definitions (tenant_id,id,code,name,symbol,dimension,base_scale_numerator,base_scale_denominator,active,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,1,'x','x')",
    )
    .bind(tenantId, `unit-${code.toLowerCase()}`, code, code, code, dimension, n, d)
    .run();
}

describe("standard units", () => {
  it("gives a restaurant with no units the standard set, once", async () => {
    await ensureStandardUnits(db, tenantId);
    await ensureStandardUnits(db, tenantId);
    expect(await units()).toEqual([
      { code: "DOZEN", dimension: "COUNT", n: 12, d: 1 },
      { code: "G", dimension: "MASS", n: 1, d: 1 },
      { code: "KG", dimension: "MASS", n: 1000, d: 1 },
      { code: "L", dimension: "VOLUME", n: 1000, d: 1 },
      { code: "ML", dimension: "VOLUME", n: 1, d: 1 },
      { code: "PCS", dimension: "COUNT", n: 1, d: 1 },
    ]);
  });

  it("corrects imported units that were all saved as 1, so 1 kg is 1000 g", async () => {
    await addUnit("KGS", "MASS");
    await addUnit("GM", "MASS");
    await addUnit("CRATE", "OTHER");
    await ensureStandardUnits(db, tenantId);
    const byCode = Object.fromEntries((await units()).map((unit) => [unit.code, [unit.n, unit.d]]));
    expect(byCode).toMatchObject({ KGS: [1000, 1], GM: [1, 1], CRATE: [1, 1], KG: [1000, 1] });
  });

  it("leaves a dimension the restaurant scaled by hand", async () => {
    await addUnit("KG", "MASS");
    await addUnit("BAG", "MASS", 50, 1);
    await ensureStandardUnits(db, tenantId);
    const byCode = Object.fromEntries((await units()).map((unit) => [unit.code, [unit.n, unit.d]]));
    expect(byCode).toMatchObject({ KG: [1, 1], BAG: [50, 1] });
  });

  it("knows a code's scale only within its own dimension", () => {
    expect(knownUnitScale("ltr", "VOLUME")).toEqual([1000, 1]);
    expect(knownUnitScale("mg", "MASS")).toEqual([1, 1000]);
    expect(knownUnitScale("KG", "VOLUME")).toBeUndefined();
    expect(knownUnitScale("CRATE", "OTHER")).toBeUndefined();
  });

  it("gives the same scales in SQL for imports", async () => {
    const scale = knownUnitScaleSql("c", "dim");
    const rows = (
      await db
        .prepare(
          `SELECT c,dim,${scale.numerator} n,${scale.denominator} d FROM (
             SELECT 'kgs' c,'MASS' dim UNION ALL SELECT 'MG','MASS' UNION ALL SELECT 'L','VOLUME'
             UNION ALL SELECT 'KG','VOLUME' UNION ALL SELECT 'BOX','OTHER') ORDER BY c`,
        )
        .all<{ c: string; n: number; d: number }>()
    ).results;
    expect(rows?.map((row) => [row.c, row.n, row.d])).toEqual([
      ["BOX", 1, 1],
      ["KG", 1, 1],
      ["L", 1000, 1],
      ["MG", 1, 1000],
      ["kgs", 1000, 1],
    ]);
  });
});
