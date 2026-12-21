import { describe, expect, it, vi } from "vitest";
import {
  paymentCollections,
  transactionCollections,
} from "@/server/database/authoritative-transaction-repository";
import {
  deriveDomainEvents,
  domainEventCatalogue,
  domainEventFromRow,
  domainEventPayloadSchema,
  sha256Hex,
  unpublishedEntityTypes,
  type DomainEventRow,
} from "./domain-events";

const order = (status: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ id: "order-1", branchId: "branch-a", status, total: 1500, ...extra });

describe("hybrid domain event catalogue", () => {
  it("defines a contract for every persisted transaction collection", () => {
    const persisted = [
      ...transactionCollections.map((key) => `state:${key}`),
      ...paymentCollections.map((key) => `payments:${key}`),
    ];
    for (const entityType of persisted) {
      expect(
        entityType in domainEventCatalogue || unpublishedEntityTypes.includes(entityType),
        entityType,
      ).toBe(true);
    }
    // No orphan contracts either: every catalogue entry is a real persisted collection.
    for (const entityType of Object.keys(domainEventCatalogue))
      expect(persisted, entityType).toContain(entityType);
  });

  it("uses unique, stable aggregate names", () => {
    const names = Object.values(domainEventCatalogue).map((entry) => entry.aggregateType);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-z]+\.[a-z_]+$/);
  });
});

describe("hybrid domain event derivation", () => {
  it("derives one event per changed record with the transition and committed version", async () => {
    const events = await deriveDomainEvents([
      {
        entityType: "state:orders",
        entityId: "order-1",
        after: { branchId: "branch-a", status: "OPEN", payloadJson: order("OPEN") },
      },
      {
        entityType: "state:bills",
        entityId: "bill-1",
        before: { branchId: "branch-a", status: "OPEN", payloadJson: "{}", version: 3 },
        after: { branchId: "branch-a", status: "PAID", payloadJson: '{"x":1}' },
      },
      {
        entityType: "state:inventory",
        entityId: "item-1",
        before: { status: null, payloadJson: '{"a":1}', version: 2 },
        after: { status: null, payloadJson: '{"a":2}' },
      },
      {
        entityType: "state:recipes",
        entityId: "recipe-1",
        before: { branchId: null, payloadJson: '{"r":1}', version: 7 },
      },
    ]);
    expect(events.map((event) => [event.type, event.aggregateVersion])).toEqual([
      ["pos.order.created", 1],
      ["finance.invoice.status_changed", 4],
      ["inventory.item.updated", 3],
      ["kitchen.recipe.removed", 7],
    ]);
    expect(JSON.parse(events[1]!.payloadJson)).toMatchObject({
      change: "status_changed",
      status: "PAID",
      previousStatus: "OPEN",
    });
    expect(events[0]!.branchId).toBe("branch-a");
    expect(events[2]!.branchId).toBeUndefined();
    expect(JSON.parse(events[3]!.payloadJson)).toEqual({ change: "removed" });
    for (const event of events) {
      expect(event.payloadHash).toBe(await sha256Hex(event.payloadJson));
      expect(event.id).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect(new Set(events.map((event) => event.id)).size).toBe(events.length);
  });

  it("publishes nothing for unchanged, root or audit records", async () => {
    expect(
      await deriveDomainEvents([
        {
          entityType: "state:orders",
          entityId: "order-1",
          before: { status: "OPEN", payloadJson: order("OPEN"), version: 1 },
          after: { status: "OPEN", payloadJson: order("OPEN") },
        },
        { entityType: "state:root", entityId: "root", after: { payloadJson: "{}" } },
        { entityType: "state:auditEvents", entityId: "a", after: { payloadJson: "{}" } },
        { entityType: "payments:auditEvents", entityId: "b", after: { payloadJson: "{}" } },
      ]),
    ).toEqual([]);
  });

  it("skips a record it cannot describe instead of failing the business commit", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const events = await deriveDomainEvents([
        { entityType: "state:unknownThing", entityId: "x", after: { payloadJson: "{}" } },
        { entityType: "state:orders", entityId: "o".repeat(201), after: { payloadJson: "{}" } },
        { entityType: "state:orders", entityId: "order-2", after: { payloadJson: "{}" } },
      ]);
      expect(events.map((event) => event.aggregateId)).toEqual(["order-2"]);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("never copies record contents (amounts, names, references) into an event", async () => {
    const [event] = await deriveDomainEvents([
      {
        entityType: "state:payments",
        entityId: "payment-1",
        after: {
          branchId: "branch-a",
          status: "CONFIRMED",
          payloadJson: JSON.stringify({ amount: 999, phone: "0700000000", reference: "QX12" }),
        },
      },
    ]);
    expect(event!.payloadJson).not.toMatch(/999|0700000000|QX12/);
    expect(Object.keys(JSON.parse(event!.payloadJson)).sort()).toEqual(
      ["change", "recordHash", "status"].sort(),
    );
    expect(domainEventPayloadSchema.safeParse({ change: "created", amount: 1 }).success).toBe(
      false,
    );
  });

  it("refuses to serve a stored event whose payload no longer matches its hash", async () => {
    const payload = JSON.stringify({ change: "created", status: "OPEN" });
    const row: DomainEventRow = {
      sequence: 1,
      id: crypto.randomUUID(),
      branch_id: "branch-a",
      event_type: "pos.order.created",
      schema_version: 1,
      aggregate_type: "pos.order",
      aggregate_id: "order-1",
      aggregate_version: 1,
      commit_revision: 1,
      command: "upsertOrderDraft",
      correlation_id: "c",
      causation_id: "k",
      occurred_at: new Date().toISOString(),
      payload_json: payload,
      payload_hash: await sha256Hex(payload),
    };
    await expect(domainEventFromRow(row)).resolves.toMatchObject({ sequence: 1 });
    await expect(
      domainEventFromRow({ ...row, payload_json: payload.replace("OPEN", "PAID") }),
    ).rejects.toThrow(/integrity/);
  });
});
