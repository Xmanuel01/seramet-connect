import { describe, expect, it } from "vitest";
import {
  activeOrderFilters,
  initialOrderFilters,
  matchesOrderFilters,
  orderIsOpen,
  orderQuantity,
} from "./order-list-filters";
import type { TransactionOrder } from "@/lib/transaction-engine";

const order = {
  id: "ORD-001",
  customer: "Guest",
  cashier: "Beverly",
  channel: "DELIVERY",
  status: "SENT_TO_KITCHEN",
  paymentStatus: "UNPAID",
  createdAt: "2026-12-14T22:30:00Z",
  lines: [
    { id: "a", quantity: 3 },
    { id: "b", quantity: 2, productionStatus: "CANCELLED" },
  ],
} as TransactionOrder;

describe("order list filters", () => {
  it("uses restaurant business dates, including after midnight cutoffs", () => {
    expect(
      matchesOrderFilters(order, initialOrderFilters("2026-12-14"), "Africa/Nairobi", 120),
    ).toBe(true);
    expect(matchesOrderFilters(order, initialOrderFilters("2026-12-14"), "Africa/Nairobi", 0)).toBe(
      false,
    );
  });

  it("combines employee, channel, status, payment, search and inclusive date range", () => {
    const filters = {
      ...initialOrderFilters("2026-12-15"),
      from: "2026-12-13",
      employee: "Beverly",
      channel: "DELIVERY",
      status: "SENT_TO_KITCHEN",
      payment: "UNPAID",
      search: "ord-001",
    };
    expect(matchesOrderFilters(order, filters, "Africa/Nairobi", 0)).toBe(true);
    expect(matchesOrderFilters(order, { ...filters, payment: "PAID" }, "Africa/Nairobi", 0)).toBe(
      false,
    );
  });

  it("counts actual quantities, not lines, excluding cancelled items", () => {
    expect(orderQuantity(order)).toBe(3);
  });

  it("puts every order in either Open or Done", () => {
    const open = (status: string, extra: object = {}) =>
      orderIsOpen({ ...order, status, ...extra } as TransactionOrder);
    for (const status of ["HELD", "OPEN", "SENT_TO_KITCHEN", "IN_PROGRESS", "READY", "SERVED"])
      expect(open(status), status).toBe(true);
    for (const status of ["PAID", "CANCELLED", "REFUNDED"])
      expect(open(status), status).toBe(false);
    // The app pays for its own order, so its rider taking it finishes it; not if cash is due.
    const app = { externalSource: { providerId: "glovo" } };
    expect(open("SERVED", { ...app, paymentStatus: "PROVIDER_RECEIVABLE" })).toBe(false);
    expect(open("READY", { ...app, paymentStatus: "PROVIDER_RECEIVABLE" })).toBe(true);
    expect(open("SERVED", { ...app, paymentStatus: "UNPAID" })).toBe(true);
  });

  it("counts filters in use, the dates as one and the search not at all", () => {
    const today = initialOrderFilters("2026-12-14");
    expect(activeOrderFilters(today, "2026-12-14")).toBe(0);
    expect(activeOrderFilters({ ...today, search: "Amina" }, "2026-12-14")).toBe(0);
    expect(activeOrderFilters({ ...today, from: "", to: "", status: "HELD" }, "2026-12-14")).toBe(
      2,
    );
  });
});
