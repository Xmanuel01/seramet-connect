import type { TransactionState } from "@/lib/transaction-engine";
import { sha256Hex } from "@/hybrid/domain-events";
import { fingerprintedEntityTypes } from "@/hybrid/data-ownership";

/**
 * Business fingerprints (docs/hybrid/phase-4/CONFLICT_RESOLUTION_POLICY.md#divergence).
 *
 * When the cloud replays a command a till committed, it must produce the same money, stock and
 * status as the till did. A fingerprint is a hash of the business-significant fields of one
 * record (amounts, quantities, prices, methods, statuses, references and business date), leaving
 * out presentation fields. The till stores the fingerprints of every financially significant
 * record its command changed; the cloud computes the same over its replay. Any difference means
 * the two sides would disagree about money or stock, so the cloud refuses to commit and opens a
 * conflict for a person to review instead of silently accepting either version.
 */
const KEEP = new Set([
  "id",
  "status",
  "paymentStatus",
  "businessDate",
  "branchId",
  "channel",
  "orderId",
  "orderIds",
  "invoiceId",
  "invoiceIds",
  "receiptId",
  "refundId",
  "paymentId",
  "drawerId",
  "drawerSessionId",
  "sourceType",
  "sourceId",
  "lines",
  "productId",
  "sku",
  "quantity",
  "unitPrice",
  "subtotal",
  "tax",
  "total",
  "paid",
  "paidAmount",
  "change",
  "received",
  "amount",
  "currency",
  "method",
  "methodId",
  "paymentMethodId",
  "category",
  "type",
  "direction",
  "reference",
  "financialComponents",
  "account",
  "accountId",
  "debit",
  "credit",
  "openingCash",
  "cashSales",
  "cashIn",
  "cashOut",
  "cashRefunds",
  "expectedDrawer",
  "physicalCount",
  "variance",
  "stock",
  "cash",
  "paymentBreakdown",
  "reconciliationStatus",
  "settlementStatus",
  "delivery",
  "charge",
  "rider",
]);
const MONEY_SUFFIX = /(Minor|Amount|Total|Quantity)$/;

/** The business projection of one record: kept keys only, objects with sorted keys. */
export function businessProjection(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(businessProjection);
  if (!value || typeof value !== "object") return value ?? null;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    if (!KEEP.has(key) && !MONEY_SUFFIX.test(key)) continue;
    const field = (value as Record<string, unknown>)[key];
    if (field === undefined) continue;
    out[key] = businessProjection(field);
  }
  return out;
}

export async function businessFingerprint(record: unknown) {
  return sha256Hex(JSON.stringify(businessProjection(record)));
}

type Keyed = Map<string, unknown>;

/** Every record of the state by `entityType|id`, as the authoritative repository stores them. */
export function recordsByKey(state: TransactionState): Keyed {
  const out: Keyed = new Map();
  const add = (entityType: string, rows: unknown) => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const id = (row as { id?: unknown } | null)?.id;
      if (typeof id === "string" && id) out.set(`${entityType}|${id}`, row);
    }
  };
  for (const [key, rows] of Object.entries(state))
    if (key !== "paymentOperations") add(`state:${key}`, rows);
  for (const [key, rows] of Object.entries(state.paymentOperations ?? {}))
    add(`payments:${key}`, rows);
  return out;
}

export type FingerprintedChange = {
  entityType: string;
  entityId: string;
  /** null when the command removed the record. */
  fingerprint: string | null;
  created: boolean;
};

/**
 * The fingerprinted records a command created, changed or removed, sorted by key. Records whose
 * business projection did not change are left out, so presentation-only differences (times,
 * names) never count as divergence.
 */
export async function fingerprintedChanges(
  before: TransactionState,
  after: TransactionState,
): Promise<FingerprintedChange[]> {
  const previous = recordsByKey(before);
  const next = recordsByKey(after);
  const keys = new Set<string>();
  for (const key of [...previous.keys(), ...next.keys()])
    if (fingerprintedEntityTypes.has(key.slice(0, key.indexOf("|")))) keys.add(key);
  const changes: FingerprintedChange[] = [];
  for (const key of [...keys].sort()) {
    const [entityType, entityId] = [
      key.slice(0, key.indexOf("|")),
      key.slice(key.indexOf("|") + 1),
    ];
    const old = previous.get(key);
    const now = next.get(key);
    const oldProjection = old === undefined ? undefined : JSON.stringify(businessProjection(old));
    const newProjection = now === undefined ? undefined : JSON.stringify(businessProjection(now));
    if (oldProjection === newProjection) continue;
    changes.push({
      entityType,
      entityId,
      fingerprint: newProjection === undefined ? null : await sha256Hex(newProjection),
      created: old === undefined,
    });
  }
  return changes;
}

export type FingerprintDifference = {
  entityType: string;
  entityId: string;
  local: string | null | "ABSENT";
  cloud: string | null | "ABSENT";
};

/** Differences between the till's and the cloud's changes for the same command. */
export function compareFingerprints(
  local: readonly FingerprintedChange[],
  cloud: readonly FingerprintedChange[],
): FingerprintDifference[] {
  const key = (change: { entityType: string; entityId: string }) =>
    `${change.entityType}|${change.entityId}`;
  const localByKey = new Map(local.map((change) => [key(change), change]));
  const cloudByKey = new Map(cloud.map((change) => [key(change), change]));
  const differences: FingerprintDifference[] = [];
  for (const k of [...new Set([...localByKey.keys(), ...cloudByKey.keys()])].sort()) {
    const l = localByKey.get(k);
    const c = cloudByKey.get(k);
    if (l && c && l.fingerprint === c.fingerprint) continue;
    const [entityType, entityId] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
    differences.push({
      entityType,
      entityId,
      local: l ? l.fingerprint : "ABSENT",
      cloud: c ? c.fingerprint : "ABSENT",
    });
  }
  return differences;
}

export type RepricedLine = {
  orderId: string;
  lineId: string;
  productId: string;
  name: string;
  unitPrice: number;
};

/**
 * The catalogue order lines a command added or whose unit price it changed, with the price the
 * command carried. A replayed till command keeps the price the till charged (the line's own
 * unitPrice, which both sides fingerprint), so this is what the cloud compares with its current
 * catalogue to note offline sales taken at an older price. Lines without a product are left out.
 */
export function repricedOrderLines(
  before: TransactionState,
  after: TransactionState,
): RepricedLine[] {
  const previous = new Map<string, number>();
  for (const order of before.orders ?? [])
    for (const line of order.lines ?? []) previous.set(`${order.id}|${line.id}`, line.unitPrice);
  const lines: RepricedLine[] = [];
  for (const order of after.orders ?? [])
    for (const line of order.lines ?? []) {
      if (!line.productId) continue;
      if (previous.get(`${order.id}|${line.id}`) === line.unitPrice) continue;
      lines.push({
        orderId: order.id,
        lineId: line.id,
        productId: line.productId,
        name: line.name,
        unitPrice: line.unitPrice,
      });
    }
  return lines;
}
