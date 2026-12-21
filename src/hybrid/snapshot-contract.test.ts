import { describe, expect, it } from "vitest";
import {
  decodeRecordCursor,
  decodeTableCursor,
  encodeRecordCursor,
  keysetPredicate,
  recordRefsSchema,
  scopePredicate,
  snapshotTable,
  snapshotTables,
} from "@/hybrid/snapshot-contract";

describe("branch snapshot contract", () => {
  it("never sends secrets or staff contact details", () => {
    expect(snapshotTable("users")?.redact).toEqual(
      expect.arrayContaining(["email", "normalized_email", "phone"]),
    );
    expect(snapshotTable("provider_connections")?.redact).toContain("secret_reference");
    expect(snapshotTable("hybrid_devices")).toBeUndefined();
    expect(snapshotTable("audit_events")).toBeUndefined();
    expect(new Set(snapshotTables.map((table) => table.name)).size).toBe(snapshotTables.length);
  });

  it("scopes every table to the tenant and, where it applies, the enrolled branch", () => {
    for (const table of snapshotTables) {
      const predicate = scopePredicate(table, "tenant-1", "branch-1");
      expect(predicate.values[0]).toBe("tenant-1");
      if (["branch", "branch-or-tenant", "this-branch", "branch-users"].includes(table.scope))
        expect(predicate.values).toContain("branch-1");
    }
    expect(scopePredicate(snapshotTable("branches")!, "t", "b")).toEqual({
      sql: "tenant_id = ? AND id = ?",
      values: ["t", "b"],
    });
  });

  it("pages by key and rejects malformed cursors", () => {
    expect(keysetPredicate(["tenant_id", "id"], ["t", "x"])).toEqual({
      sql: "((tenant_id > ?) OR (tenant_id = ? AND id > ?))",
      values: ["t", "t", "x"],
    });
    const users = snapshotTable("users")!;
    expect(decodeTableCursor(JSON.stringify(users.key.map(() => "a")), users)).toHaveLength(
      users.key.length,
    );
    expect(decodeTableCursor("not json", users)).toBeNull();
    expect(decodeTableCursor(JSON.stringify([{}]), users)).toBeNull();
    const cursor = encodeRecordCursor({ entityType: "state:orders", entityId: "ORD-1" });
    expect(decodeRecordCursor(cursor)).toEqual({ entityType: "state:orders", entityId: "ORD-1" });
    expect(decodeRecordCursor("|x")).toBeNull();
  });

  it("accepts only transaction record references, in bounded batches", () => {
    expect(
      recordRefsSchema.safeParse({ refs: [{ entityType: "state:orders", entityId: "ORD-1" }] })
        .success,
    ).toBe(true);
    expect(
      recordRefsSchema.safeParse({ refs: [{ entityType: "users", entityId: "u1" }] }).success,
    ).toBe(false);
    expect(recordRefsSchema.safeParse({ refs: [] }).success).toBe(false);
    expect(
      recordRefsSchema.safeParse({
        refs: Array.from({ length: 201 }, (_, index) => ({
          entityType: "state:orders",
          entityId: `ORD-${index}`,
        })),
      }).success,
    ).toBe(false);
  });
});
