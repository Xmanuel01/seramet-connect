import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { withReplayContext, seededUuidFactory } from "@/hybrid/replay-context";
import {
  businessProjection,
  compareFingerprints,
  fingerprintedChanges,
  repricedOrderLines,
} from "@/hybrid/business-fingerprint";
import {
  conflictStrategies,
  dataOwnershipMatrix,
  fingerprintedEntityTypes,
  ownershipOf,
} from "@/hybrid/data-ownership";
import {
  classifyConflict,
  conflictTypeForReplayError,
  conflictTypes,
} from "@/hybrid/conflict-policy";
import { compareDaySummaries, type DaySummary } from "@/hybrid/reconciliation";
import { commandBatchSchema, ingestionLimits } from "@/hybrid/ingestion-contract";
import { transactionRecordIdNamespace } from "@/lib/transaction-engine";
import type { TransactionState } from "@/lib/transaction-engine";

describe("replay context", () => {
  const context = { clock: "2026-12-18T09:15:00.000Z", uuidSeed: "command-0001-abcdef" };

  it("gives the rules the till's clock and the same identifiers on every run", () => {
    const run = () =>
      withReplayContext(context, () => ({
        now: new Date().toISOString(),
        epoch: Date.now(),
        ids: [crypto.randomUUID(), crypto.randomUUID()],
      }));
    const first = run();
    expect(first.now).toBe(context.clock);
    expect(first.epoch).toBe(Date.parse(context.clock));
    expect(run()).toEqual(first);
    expect(first.ids[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(first.ids[0]).not.toBe(first.ids[1]);
    expect(seededUuidFactory("another-seed-1")()).not.toBe(first.ids[0]);
  });

  it("restores the real clock, identifiers and namespace, also after an error", () => {
    const namespace = transactionRecordIdNamespace();
    expect(() =>
      withReplayContext({ ...context, recordNamespace: "ABCD1234" }, () => {
        throw new Error("rule refused");
      }),
    ).toThrow("rule refused");
    expect(Date.now()).toBeGreaterThan(Date.parse("2026-01-01T00:00:00Z"));
    expect(new Date().toISOString()).not.toBe(context.clock);
    expect(transactionRecordIdNamespace()).toBe(namespace);
    expect(crypto.randomUUID()).not.toBe(crypto.randomUUID());
  });

  it("refuses asynchronous rules, nesting and malformed clocks", () => {
    expect(() => withReplayContext(context, () => Promise.resolve(1))).toThrow(/synchronous/);
    expect(() => withReplayContext(context, () => withReplayContext(context, () => 1))).toThrow(
      /nested/,
    );
    expect(() => withReplayContext({ ...context, clock: "yesterday" }, () => 1)).toThrow();
    expect(() => withReplayContext({ ...context, uuidSeed: "short" }, () => 1)).toThrow();
  });
});

describe("business fingerprints", () => {
  const empty = { orders: [], bills: [], payments: [] } as unknown as TransactionState;
  const bill = {
    id: "INV-1",
    total: 1200,
    paid: 0,
    status: "OPEN",
    updatedAt: "a",
    cashierName: "x",
  };

  it("ignore presentation-only changes and catch money changes", async () => {
    const before = { ...empty, bills: [bill] } as unknown as TransactionState;
    const cosmetic = { ...empty, bills: [{ ...bill, updatedAt: "b", cashierName: "y" }] };
    expect(businessProjection(bill)).toEqual(businessProjection(cosmetic.bills[0]));
    expect(await fingerprintedChanges(before, cosmetic as unknown as TransactionState)).toEqual([]);
    const paid = { ...empty, bills: [{ ...bill, paid: 1200, status: "PAID" }] };
    const changes = await fingerprintedChanges(before, paid as unknown as TransactionState);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ entityId: "INV-1", created: false });
    const otherTotal = { ...empty, bills: [{ ...bill, paid: 1100, status: "PAID" }] };
    const other = await fingerprintedChanges(before, otherTotal as unknown as TransactionState);
    expect(compareFingerprints(changes, other)).toHaveLength(1);
    expect(compareFingerprints(changes, changes)).toEqual([]);
    expect(compareFingerprints(changes, [])[0]).toMatchObject({ cloud: "ABSENT" });
  });

  it("list the catalogue lines a command added or repriced, at the till's price", () => {
    const line = (id: string, unitPrice: number, productId?: string) => ({
      id,
      ...(productId ? { productId } : {}),
      name: id.toUpperCase(),
      category: "Food",
      quantity: 1,
      unitPrice,
    });
    const before = {
      ...empty,
      orders: [{ id: "ORD-1", lines: [line("a", 1200, "menu-nyama")] }],
    } as unknown as TransactionState;
    const after = {
      ...empty,
      orders: [
        {
          id: "ORD-1",
          lines: [line("a", 1200, "menu-nyama"), line("b", 800, "menu-pilau"), line("c", 50)],
        },
        { id: "ORD-2", lines: [line("d", 250, "menu-juice")] },
      ],
    } as unknown as TransactionState;
    expect(repricedOrderLines(before, after)).toEqual([
      { orderId: "ORD-1", lineId: "b", productId: "menu-pilau", name: "B", unitPrice: 800 },
      { orderId: "ORD-2", lineId: "d", productId: "menu-juice", name: "D", unitPrice: 250 },
    ]);
    expect(repricedOrderLines(after, after)).toEqual([]);
  });
});

describe("data ownership matrix", () => {
  const migrations = readdirSync(resolve(process.cwd(), "migrations"))
    .filter((file) => file.endsWith(".sql"))
    .map((file) => readFileSync(resolve(process.cwd(), "migrations", file), "utf8"))
    .join("\n")
    .concat(readFileSync(resolve(process.cwd(), "src/local-runtime/local-schema.ts"), "utf8"));

  it("covers every entity the directive names, each with its own decisions", () => {
    const ids = dataOwnershipMatrix.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const required of [
      "orders",
      "payments",
      "invoices",
      "receipts",
      "refunds",
      "inventory-movements",
      "recipes",
      "production-records",
      "kitchen-bar-tickets",
      "delivery-assignments",
      "rider-settlements",
      "financial-journals",
      "cash-movements",
      "daily-closing",
      "financial-periods",
      "payment-reconciliation",
      "marketplace-orders",
      "products-and-menu",
      "staff-permissions",
      "branch-settings",
      "printer-configurations",
      "audit-records",
    ])
      expect(ids).toContain(required);
    // Not one universal strategy.
    expect(new Set(dataOwnershipMatrix.map((entry) => entry.conflict)).size).toBeGreaterThan(3);
    for (const entry of dataOwnershipMatrix) {
      expect(conflictStrategies).toContain(entry.conflict);
      for (const field of ["writer", "readers", "versioning", "retention", "deletion", "security"])
        expect(String(entry[field as keyof typeof entry]).length).toBeGreaterThan(3);
    }
  });

  it("names only storage that exists", () => {
    for (const entry of dataOwnershipMatrix)
      for (const storage of entry.storage) {
        if (storage.includes(":")) continue;
        expect(migrations, `${entry.id}: ${storage}`).toMatch(
          new RegExp(`CREATE TABLE (IF NOT EXISTS )?${storage}\\b`),
        );
      }
  });

  it("never lets money be decided by last write wins", () => {
    for (const id of ["payments", "invoices", "refunds", "financial-journals", "cash-movements"]) {
      const entry = dataOwnershipMatrix.find((row) => row.id === id)!;
      expect(entry.conflict).not.toMatch(/LAST_WRITE/);
      expect(entry.fingerprinted).toBe(true);
    }
    expect(ownershipOf("state:orders")?.id).toBe("orders");
    expect(fingerprintedEntityTypes.has("state:inventory")).toBe(false);
  });
});

describe("conflict policy", () => {
  it("classifies every conflict type and keeps money disputes for a person", () => {
    for (const type of conflictTypes) {
      const result = classifyConflict({ type, domain: "PAYMENTS" });
      expect(result.allowed.length).toBeGreaterThan(0);
      if (type !== "DEPENDENCY_BLOCKED") expect(result.resolution).toBe("MANUAL");
    }
    expect(classifyConflict({ type: "BUSINESS_DIVERGENCE", domain: "PAYMENTS" }).severity).toBe(
      "CRITICAL",
    );
    expect(conflictTypeForReplayError({ code: "PERIOD_CLOSED" })).toBe("CLOSED_PERIOD");
    expect(conflictTypeForReplayError({ message: "Permission orders.cancel is required" })).toBe(
      "PERMISSION_REVOKED",
    );
    expect(conflictTypeForReplayError({ message: "something new" })).toBe("BUSINESS_RULE_REJECTED");
  });
});

describe("reconciliation comparison", () => {
  const summary = (): DaySummary => ({
    version: 1,
    branchId: "branch-west",
    businessDate: "2026-12-18",
    counts: { orders: 2 },
    money: { paymentsMinor: 250_000 },
    paymentsByMethod: { cash: 250_000 },
    ids: {
      orders: ["o1", "o2"],
      invoices: ["i1"],
      payments: ["p1"],
      receipts: [],
      refunds: [],
      stockMovements: [],
      cashMovements: [],
    },
    integrity: { overpaidInvoices: [], unbalancedJournals: [], duplicatePaymentReferences: [] },
  });
  const settled = { pending: 0, held: 0, unverified: 0 };

  it("balances only when every id and shilling matches and nothing is waiting", () => {
    expect(compareDaySummaries(summary(), summary(), settled)).toEqual({
      status: "BALANCED",
      discrepancies: [],
    });
    expect(compareDaySummaries(summary(), summary(), { ...settled, pending: 1 }).status).toBe(
      "INCOMPLETE",
    );
    expect(compareDaySummaries(summary(), summary(), { ...settled, unverified: 1 }).status).toBe(
      "INCOMPLETE",
    );
    const cloud = summary();
    cloud.ids.payments = [];
    cloud.money["paymentsMinor"] = 249_999;
    const result = compareDaySummaries(summary(), cloud, settled);
    expect(result.status).toBe("DISCREPANCIES");
    expect(result.discrepancies.map((row) => row.kind)).toEqual(
      expect.arrayContaining(["MISSING_IN_CLOUD", "AMOUNT_MISMATCH"]),
    );
  });
});

describe("ingestion contract", () => {
  it("bounds a batch", () => {
    const command = {
      commandId: crypto.randomUUID(),
      uploadSequence: 1,
      idempotencyKey: "command:1",
      authorityEpoch: 1,
      fencingToken: crypto.randomUUID(),
      action: "settleInvoice",
      actorId: "user-amina",
      payload: {},
      payloadHash: "0".repeat(64),
      clockAt: "2026-12-18T09:15:00.000Z",
      committedAt: "2026-12-18T09:15:00.000Z",
      changes: [],
    };
    const batch = (count: number) => ({
      protocolVersion: 1,
      pendingAfterBatch: 0,
      commands: Array.from({ length: count }, (_, index) => ({
        ...command,
        uploadSequence: index + 1,
      })),
    });
    expect(commandBatchSchema.safeParse(batch(ingestionLimits.maxCommandsPerBatch)).success).toBe(
      true,
    );
    expect(
      commandBatchSchema.safeParse(batch(ingestionLimits.maxCommandsPerBatch + 1)).success,
    ).toBe(false);
    expect(commandBatchSchema.safeParse({ ...batch(1), extra: true }).success).toBe(false);
  });
});
