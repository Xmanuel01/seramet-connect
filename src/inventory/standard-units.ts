import type { D1Database, D1PreparedStatement } from "@/server/database/d1";

type Dimension = "MASS" | "VOLUME" | "COUNT";

type StandardUnit = {
  code: string;
  name: string;
  symbol: string;
  dimension: Dimension;
  /** Size in the dimension's base unit (grams, millilitres, pieces) as numerator/denominator. */
  scale: readonly [number, number];
};

/**
 * Units every restaurant starts with. Same-dimension units convert by these scales, so a recipe
 * in grams takes the right amount from stock held in kilograms.
 */
export const standardUnits: readonly StandardUnit[] = [
  { code: "G", name: "Gram", symbol: "g", dimension: "MASS", scale: [1, 1] },
  { code: "KG", name: "Kilogram", symbol: "kg", dimension: "MASS", scale: [1000, 1] },
  { code: "ML", name: "Millilitre", symbol: "ml", dimension: "VOLUME", scale: [1, 1] },
  { code: "L", name: "Litre", symbol: "L", dimension: "VOLUME", scale: [1000, 1] },
  { code: "PCS", name: "Piece", symbol: "pcs", dimension: "COUNT", scale: [1, 1] },
  { code: "DOZEN", name: "Dozen", symbol: "doz", dimension: "COUNT", scale: [12, 1] },
];

/** Other spellings an import may use, with the scale they mean. */
const aliasScales: Readonly<
  Record<string, { dimension: Dimension; scale: readonly [number, number] }>
> = {
  MG: { dimension: "MASS", scale: [1, 1000] },
  GM: { dimension: "MASS", scale: [1, 1] },
  GMS: { dimension: "MASS", scale: [1, 1] },
  GRAM: { dimension: "MASS", scale: [1, 1] },
  GRAMS: { dimension: "MASS", scale: [1, 1] },
  KGS: { dimension: "MASS", scale: [1000, 1] },
  KILO: { dimension: "MASS", scale: [1000, 1] },
  KILOS: { dimension: "MASS", scale: [1000, 1] },
  KILOGRAM: { dimension: "MASS", scale: [1000, 1] },
  KILOGRAMS: { dimension: "MASS", scale: [1000, 1] },
  CL: { dimension: "VOLUME", scale: [10, 1] },
  DL: { dimension: "VOLUME", scale: [100, 1] },
  LT: { dimension: "VOLUME", scale: [1000, 1] },
  LTR: { dimension: "VOLUME", scale: [1000, 1] },
  LTRS: { dimension: "VOLUME", scale: [1000, 1] },
  LITRE: { dimension: "VOLUME", scale: [1000, 1] },
  LITRES: { dimension: "VOLUME", scale: [1000, 1] },
  LITER: { dimension: "VOLUME", scale: [1000, 1] },
  LITERS: { dimension: "VOLUME", scale: [1000, 1] },
  PC: { dimension: "COUNT", scale: [1, 1] },
  PIECE: { dimension: "COUNT", scale: [1, 1] },
  PIECES: { dimension: "COUNT", scale: [1, 1] },
  EA: { dimension: "COUNT", scale: [1, 1] },
  EACH: { dimension: "COUNT", scale: [1, 1] },
  DOZ: { dimension: "COUNT", scale: [12, 1] },
};

/** The scale a unit code means within its dimension, or undefined for a code we don't know. */
export function knownUnitScale(code: string, dimension: string) {
  const upper = code.trim().toUpperCase();
  const standard = standardUnits.find((unit) => unit.code === upper);
  const known = standard ?? aliasScales[upper];
  return known && known.dimension === dimension ? known.scale : undefined;
}

/**
 * SQL for the numerator and denominator a unit code means (1 for codes we don't know), for
 * imports that insert units with INSERT ... SELECT. Built only from the constant tables above.
 */
export function knownUnitScaleSql(codeSql: string, dimensionSql: string) {
  const known = [
    ...standardUnits.map((unit) => [unit.code, unit] as const),
    ...Object.entries(aliasScales),
  ].filter(([, unit]) => unit.scale[0] !== 1 || unit.scale[1] !== 1);
  const part = (index: 0 | 1) =>
    `CASE${known
      .map(
        ([code, unit]) =>
          ` WHEN UPPER(${codeSql})='${code}' AND ${dimensionSql}='${unit.dimension}' THEN ${unit.scale[index]}`,
      )
      .join("")} ELSE 1 END`;
  return { numerator: part(0), denominator: part(1) };
}

/** Stable per-tenant id, the same one a stock import gives the code. */
export function standardUnitId(code: string) {
  return `unit-${code.toLowerCase()}`;
}

/**
 * Adds any missing standard unit, and corrects known units that were saved with the wrong
 * scale (a stock import used to save every unit as 1, so 1 kg counted as 1 g). Only a
 * dimension whose units are all still 1 is corrected; one set up with its own scales is kept.
 */
export async function ensureStandardUnits(db: D1Database, tenantId: string) {
  const existing = await db
    .prepare(
      "SELECT code,dimension,base_scale_numerator,base_scale_denominator FROM unit_definitions WHERE tenant_id=?",
    )
    .bind(tenantId)
    .all<{
      code: string;
      dimension: string;
      base_scale_numerator: number;
      base_scale_denominator: number;
    }>();
  const rows = existing.results ?? [];
  const codes = new Set(rows.map((row) => row.code.toUpperCase()));
  const stamp = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];
  for (const unit of standardUnits) {
    if (codes.has(unit.code)) continue;
    statements.push(
      db
        .prepare(
          `INSERT INTO unit_definitions
            (tenant_id,id,code,name,symbol,dimension,base_scale_numerator,base_scale_denominator,
             active,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,1,?,?)
           ON CONFLICT DO NOTHING`,
        )
        .bind(
          tenantId,
          standardUnitId(unit.code),
          unit.code,
          unit.name,
          unit.symbol,
          unit.dimension,
          unit.scale[0],
          unit.scale[1],
          stamp,
          stamp,
        ),
    );
  }
  // A dimension where some unit already has its own scale was set up by hand; leave it.
  const scaled = new Set(
    rows
      .filter((row) => row.base_scale_numerator !== 1 || row.base_scale_denominator !== 1)
      .map((row) => row.dimension),
  );
  for (const row of rows) {
    if (scaled.has(row.dimension)) continue;
    const scale = knownUnitScale(row.code, row.dimension);
    if (!scale) continue;
    if (row.base_scale_numerator === scale[0] && row.base_scale_denominator === scale[1]) continue;
    statements.push(
      db
        .prepare(
          `UPDATE unit_definitions SET base_scale_numerator=?,base_scale_denominator=?,updated_at=?
           WHERE tenant_id=? AND code=? AND dimension=?`,
        )
        .bind(scale[0], scale[1], stamp, tenantId, row.code, row.dimension),
    );
  }
  if (statements.length) await db.batch(statements);
}
