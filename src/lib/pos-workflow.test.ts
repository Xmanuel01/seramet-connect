import { beforeEach, describe, expect, it } from "vitest";
import {
  TransactionEngine,
  createEmptyTransactionState,
  type OrderDraft,
} from "@/lib/transaction-engine";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_NGONG_BRANCH_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import { acknowledgedSyncStatus, transactionCacheKey } from "@/offline/offline-store";
import {
  formatPosClock,
  invoiceBusinessDate,
  pendingPosOrders,
  filterPosOrdersByChannel,
  resolvePosOrderChannel,
  mayRecallPosOrder,
  branchBusinessToday,
  recordBusinessDate,
  resolvePosTimeZone,
  acknowledgedKitchenDispatch,
} from "./pos-workflow";
import { kitchenPrintRecoveryItems } from "./kitchen-print-recovery";
import { startKitchenPrintBypass } from "./kitchen-print-bypass";

describe("POS production queue separation", () => {
  const orders = [
    { id: "held-1", status: "HELD" as const },
    { id: "held-2", status: "HELD" as const },
    { id: "held-3", status: "HELD" as const },
  ];
  it("keeps orders in the queue through the kitchen until they are billed", () => {
    const bills: { orderIds: string[] }[] = [];
    expect(pendingPosOrders(orders, bills)).toHaveLength(3);
    const firstSent = orders.map((order) =>
      order.id === "held-1" ? { ...order, status: "SENT_TO_KITCHEN" as const } : order,
    );
    expect(pendingPosOrders(firstSent, bills)).toHaveLength(3);
    const secondBilled = firstSent.map((order) =>
      order.id === "held-2" ? { ...order, status: "BILL_REQUESTED" as const } : order,
    );
    bills.push({ orderIds: ["held-2"] });
    expect(pendingPosOrders(secondBilled, bills)).toHaveLength(2);
    const finalPaid = secondBilled.map((order) =>
      order.id === "held-3" ? { ...order, status: "PAID" as const } : order,
    );
    // held-1 is still in the kitchen, unbilled.
    expect(pendingPosOrders(finalPaid, bills).map((order) => order.id)).toEqual(["held-1"]);
    expect(finalPaid).toHaveLength(3); // Clearing the badge never destroys order history.
  });
});

describe("POS active-order channel filter", () => {
  const channels = [
    { id: "dine", code: "DINE_IN", displayName: "Dine In" },
    { id: "take", code: "TAKE_AWAY", displayName: "Take Away" },
    {
      id: "uber",
      code: "UBER_EATS",
      displayName: "Uber Eats",
      deliveryProviderConnectionId: "uber-connection",
    },
    {
      id: "glovo",
      code: "GLOVO",
      displayName: "Glovo",
      deliveryProviderConnectionId: "glovo-connection",
    },
    { id: "custom", code: "VIP_TAKEAWAY", displayName: "VIP takeaway" },
  ];
  const rows = [
    { id: "1", channel: "DINE_IN", status: "HELD" as const },
    { id: "2", channel: "Dine-In", status: "OPEN" as const },
    { id: "3", channel: "take", status: "READY" as const },
    { id: "4", channel: "Uber Eats", status: "SENT_TO_KITCHEN" as const },
    { id: "5", channel: "GLOVO", status: "HELD" as const },
    { id: "6", channel: "VIP_TAKEAWAY", status: "OPEN" as const },
    { id: "7", channel: "Historical channel", status: "SERVED" as const },
    { id: "8", channel: "DINE_IN", status: "PAID" as const },
    { id: "9", channel: "DINE_IN", status: "HELD" as const },
  ];
  const active = pendingPosOrders(rows, [{ orderIds: ["9"] }]);

  it("filters the existing unbilled queue by configured ID, code and display name", () => {
    const ids = (channel: string) =>
      filterPosOrdersByChannel(active, channels, channel, false).map((order) => order.id);
    expect(ids("dine")).toEqual(["1", "2"]);
    expect(ids("take")).toEqual(["3"]);
    expect(ids("uber")).toEqual(["4"]);
    expect(ids("glovo")).toEqual(["5"]);
    expect(ids("custom")).toEqual(["6"]);
    expect(ids("missing")).toEqual([]);
  });

  it("shows every active order in All, including historical channels, without changing them", () => {
    expect(filterPosOrdersByChannel(active, channels, "dine", true)).toBe(active);
    expect(active.map((order) => order.id)).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    expect(active[0]?.channel).toBe("DINE_IN");
    expect(filterPosOrdersByChannel(active, channels, undefined, false)).toEqual([]);
  });

  it("does not guess ambiguous legacy labels or conflate marketplace providers", () => {
    expect(
      resolvePosOrderChannel({ channel: "Shared" }, [
        { id: "a", code: "A", displayName: "Shared" },
        { id: "b", code: "B", displayName: "Shared" },
      ]),
    ).toBeUndefined();
    expect(resolvePosOrderChannel({ channel: "UBER_EATS" }, channels)?.id).toBe("uber");
    expect(resolvePosOrderChannel({ channel: "Glovo" }, channels)?.id).toBe("glovo");
  });

  it("normalizes legacy whitespace, hyphens and case without removing letters", () => {
    expect(resolvePosOrderChannel({ channel: "DINE IN" }, channels)?.id).toBe("dine");
    expect(resolvePosOrderChannel({ channel: "take-away" }, channels)?.id).toBe("take");
    expect(resolvePosOrderChannel({ channel: "UberEats" }, channels)?.id).toBe("uber");
    expect(resolvePosOrderChannel({ channel: "Uber Eat" }, channels)).toBeUndefined();
    // A second store on the same app: the channel links to the first store's connection only.
    const second = (metadata: object) => ({
      channel: "Uber Eats",
      externalSource: { connectionId: "second-uber-store", metadata } as never,
    });
    expect(resolvePosOrderChannel(second({ orderChannelId: "uber" }), channels)?.id).toBe("uber");
    expect(resolvePosOrderChannel(second({}), channels)).toBeUndefined();
  });

  it("does not replace an unsaved cart when recalling another order", () => {
    expect(mayRecallPosOrder(null, "1", true)).toBe(false);
    expect(mayRecallPosOrder("1", "2", true)).toBe(false);
    expect(mayRecallPosOrder("1", "1", true)).toBe(true);
    expect(mayRecallPosOrder(null, "1", false)).toBe(true);
  });
});

describe("POS business-branch clock", () => {
  it.each(["UTC", "Etc/UTC", "Etc/GMT", "GMT"])(
    "normalizes the %s onboarding default before Kenyan clock resolution",
    (zone) => {
      const resolved = resolvePosTimeZone(zone, zone, "KE", "KES");
      expect(resolved).toBe("Africa/Nairobi");
      expect(formatPosClock(new Date("2026-10-18T11:21:00Z"), "en-KE", resolved)).toBe("14:21:00");
      expect(resolvePosTimeZone(zone, zone, "GB", "GBP")).toBe(zone);
    },
  );
  it("displays the reported 11:21 UTC instant as 14:21 restaurant time", () => {
    const zone = resolvePosTimeZone("UTC", "UTC", "KE", "KES");
    expect(formatPosClock(new Date("2026-10-18T11:21:00Z"), "en-KE", zone)).toBe("14:21:00");
  });
  it.each(["en-US", "en-GB", "en-KE"])("displays midnight as 00 rather than 24 in %s", (locale) => {
    expect(formatPosClock(new Date("2026-10-14T21:00:00Z"), locale, "Africa/Nairobi")).toBe(
      "00:00:00",
    );
  });
  it("uses the configured branch timezone through DST changes", () => {
    expect(formatPosClock(new Date("2026-03-08T06:59:59Z"), "en-US", "America/New_York")).toBe(
      "01:59:59",
    );
    expect(formatPosClock(new Date("2026-03-08T07:00:00Z"), "en-US", "America/New_York")).toBe(
      "03:00:00",
    );
  });
  it("displays a UTC instant at 05:00 in Nairobi, without modifying the event timestamp", () => {
    const now = new Date("2026-09-29T02:00:00.000Z");
    expect(resolvePosTimeZone("UTC", "UTC", "KE")).toBe("Africa/Nairobi");
    expect(formatPosClock(now, "en-GB", "Africa/Nairobi")).toBe("05:00:00");
    expect(now.toISOString()).toBe("2026-09-29T02:00:00.000Z");
  });
  it("respects non-Kenyan configured branch zones", () => {
    expect(resolvePosTimeZone("Europe/London", "Africa/Nairobi", "GB")).toBe("Europe/London");
    expect(resolvePosTimeZone(undefined, "Africa/Nairobi", "KE")).toBe("Africa/Nairobi");
    expect(resolvePosTimeZone("UTC", "UTC", undefined, "KES")).toBe("Africa/Nairobi");
  });
});

describe("offline isolation and acknowledgement safety", () => {
  it("separates the same tenant's two branch transaction caches", () => {
    expect(transactionCacheKey("tenant-a", "westlands")).not.toBe(
      transactionCacheKey("tenant-a", "ngong"),
    );
  });
  it("never silently marks missing or conflicting acknowledgements as synced", () => {
    expect(acknowledgedSyncStatus("accepted")).toBe("SYNCED");
    expect(acknowledgedSyncStatus("duplicate")).toBe("SYNCED");
    expect(acknowledgedSyncStatus("conflict")).toBe("CONFLICT");
    expect(acknowledgedSyncStatus(undefined)).toBe("FAILED");
    expect(acknowledgedSyncStatus("rejected")).toBe("FAILED");
  });
});

describe("authoritative held-to-kitchen-to-invoice order continuity", () => {
  beforeEach(() => {
    setConfigurationRepositoryForTests(
      new ConfigurationRepository(createDefaultDemoPlatformState()),
    );
  });
  it("recovers acknowledged multi-station dispatch on another terminal without local print jobs", () => {
    let state = TransactionEngine.holdOrder(createEmptyTransactionState(DEMO_TENANT_ID), {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      branch: "Westlands",
      table: "04",
      customer: "Table 04",
      channel: "Dine-In",
      cashier: "Cashier",
      lines: ["MAIN KITCHEN", "BAR"].map((station, index) => ({
        id: `recovered-${index}`,
        productId: `p${index}`,
        name: `Meal ${index}`,
        category: "Meals",
        quantity: 1,
        unitPrice: 100,
        productionStation: station,
      })),
    });
    const orderId = state.orders[0]!.id;
    state = TransactionEngine.sendToKitchen(state, orderId, "Cashier");
    const pending = state.kitchenPrintObligations!;
    expect(pending).toHaveLength(2);
    const order = state.orders[0]!;
    const accepted = pending.map((ticket) => ({ ...ticket, status: "BRIDGE_ACCEPTED" as const }));
    const check = (tickets: typeof accepted | typeof pending) =>
      acknowledgedKitchenDispatch(order, tickets, DEMO_TENANT_ID, DEMO_WESTLANDS_BRANCH_ID);
    expect(check(pending)).toBe(false);
    expect(check(accepted)).toBe(true);
    expect(check([])).toBe(false);
    expect(check(accepted.slice(0, 1))).toBe(false);
    for (const status of ["PENDING", "CLAIMED", "UNCERTAIN"] as const)
      expect(check([{ ...accepted[0]!, status }, accepted[1]!])).toBe(false);
    expect(check(accepted.map((ticket) => ({ ...ticket, tenantId: "another-tenant" })))).toBe(
      false,
    );
    expect(check(accepted.map((ticket) => ({ ...ticket, branchId: DEMO_NGONG_BRANCH_ID })))).toBe(
      false,
    );
    expect(check(accepted.map((ticket) => ({ ...ticket, orderId: "another-order" })))).toBe(false);
    expect(check(accepted.map((ticket) => ({ ...ticket, kind: "REPRINT" })))).toBe(false);
    expect(check(accepted.map((ticket) => ({ ...ticket, lines: [] })))).toBe(false);
    const repeated = TransactionEngine.sendToKitchen(state, orderId, "Cashier");
    expect(repeated.kitchenPrintObligations).toHaveLength(2);
  });
  it("files kitchen tickets as bypassed while the branch printer bypass is on", () => {
    const platform = createDefaultDemoPlatformState();
    const branch = platform.branches.find((row) => row.id === DEMO_WESTLANDS_BRANCH_ID)!;
    branch.metadata = startKitchenPrintBypass(branch.metadata, {
      startedBy: "Owner",
      reason: "Kitchen printer is being replaced",
    });
    setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
    let state = TransactionEngine.holdOrder(createEmptyTransactionState(DEMO_TENANT_ID), {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      branch: "Westlands",
      table: "05",
      customer: "Table 05",
      channel: "Dine-In",
      cashier: "Cashier",
      lines: [
        {
          id: "bypass-line",
          productId: "p1",
          name: "Meal",
          category: "Meals",
          quantity: 1,
          unitPrice: 100,
          productionStation: "MAIN KITCHEN",
        },
      ],
    });
    const orderId = state.orders[0]!.id;
    state = TransactionEngine.sendToKitchen(state, orderId, "Cashier");
    const tickets = state.kitchenPrintObligations!;
    expect(tickets.map((ticket) => ticket.status)).toEqual(["BYPASSED"]);
    // The order counts as dispatched, and nothing is left for printer recovery.
    expect(
      acknowledgedKitchenDispatch(
        state.orders[0]!,
        tickets,
        DEMO_TENANT_ID,
        DEMO_WESTLANDS_BRANCH_ID,
      ),
    ).toBe(true);
    expect(kitchenPrintRecoveryItems(tickets, DEMO_WESTLANDS_BRANCH_ID)).toHaveLength(0);
    // Bypassed tickets can never be claimed for printing later.
    expect(() =>
      TransactionEngine.claimKitchenPrintObligations(
        state,
        [tickets[0]!.id],
        DEMO_WESTLANDS_BRANCH_ID,
        "Cashier",
        "claim-token",
      ),
    ).toThrow();
  });
  it("moves the exact held order out of entry pending without deleting the kitchen or invoice record", () => {
    const draft: OrderDraft = {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      branch: "Westlands",
      table: "04",
      customer: "Table 04",
      channel: "Dine-In",
      cashier: "Cashier",
      lines: [
        {
          id: "held-line",
          productId: "p1",
          name: "Chicken Biryani",
          category: "Main Meals",
          quantity: 1,
          unitPrice: 1250,
          productionStation: "MAIN KITCHEN",
        },
      ],
    };
    let state = TransactionEngine.holdOrder(createEmptyTransactionState(DEMO_TENANT_ID), draft);
    const orderId = state.orders[0]!.id;
    expect(pendingPosOrders(state.orders, state.bills).map((order) => order.id)).toEqual([orderId]);
    state = TransactionEngine.sendToKitchen(state, orderId, "Cashier");
    expect(pendingPosOrders(state.orders, state.bills).map((order) => order.id)).toEqual([orderId]);
    expect(state.orders[0]?.lines[0]?.sentAt).toBeTruthy();
    state = TransactionEngine.prepareInvoiceForPayment(state, orderId, "Cashier");
    expect(pendingPosOrders(state.orders, state.bills)).toHaveLength(0);
    expect(state.bills).toHaveLength(1);
    expect(state.bills[0]?.orderIds).toEqual([orderId]);
    expect(state.orders).toHaveLength(1);
  });
});

describe("branch-correct invoice visibility", () => {
  it("shows late-night UTC invoices on the next Kenyan calendar day", () => {
    expect(invoiceBusinessDate({ issuedAt: "2026-09-28T23:30:00.000Z" }, "Africa/Nairobi")).toBe(
      "2026-09-29",
    );
  });
  it("prefers the server business date when the restaurant uses an overnight cutoff", () => {
    expect(
      invoiceBusinessDate(
        { issuedAt: "2026-09-28T23:30:00.000Z", businessDate: "2026-09-28" },
        "Africa/Nairobi",
      ),
    ).toBe("2026-09-28");
  });
  it("uses branch local time and cutoff only for legacy records without a server date", () => {
    const timestamp = "2026-10-02T22:30:00.000Z";
    expect(recordBusinessDate(undefined, timestamp, "Africa/Nairobi")).toBe("2026-10-03");
    expect(recordBusinessDate(undefined, timestamp, "Africa/Nairobi", 240)).toBe("2026-10-02");
    expect(recordBusinessDate("2026-10-01", timestamp, "Africa/Nairobi", 240)).toBe("2026-10-01");
  });
});

describe("real three-order cashier-to-kitchen-to-payment acceptance", () => {
  beforeEach(() => {
    setConfigurationRepositoryForTests(
      new ConfigurationRepository(createDefaultDemoPlatformState()),
    );
  });

  it("decrements pending 3→2→1→0 without deleting kitchen history or duplicating paid receipts", () => {
    const makeDraft = (number: number): OrderDraft => ({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      branch: "Westlands",
      table: String(number).padStart(2, "0"),
      customer: `Table ${number}`,
      channel: "Dine-In",
      cashier: "Cashier",
      lines: [
        {
          id: `test-line-${number}`,
          productId: "p1",
          name: "Chicken Biryani",
          category: "Main Meals",
          quantity: 1,
          unitPrice: 1250,
          productionStation: "MAIN KITCHEN",
        },
      ],
    });
    let state = createEmptyTransactionState(DEMO_TENANT_ID);
    const ids: string[] = [];
    for (const number of [1, 2, 3]) {
      state = TransactionEngine.holdOrder(state, makeDraft(number));
      ids.push(state.orders[0]!.id);
    }
    expect(new Set(ids).size).toBe(3);
    expect(pendingPosOrders(state.orders, state.bills)).toHaveLength(3);
    expect(state.bills).toHaveLength(0);

    // Send the first held order to the kitchen, but do not bill it yet.
    state = TransactionEngine.sendToKitchen(state, ids[0]!, "Cashier");
    expect(pendingPosOrders(state.orders, state.bills)).toHaveLength(3);

    // A separate held order must dispatch and produce only its own invoice.
    state = TransactionEngine.sendToKitchen(state, ids[1]!, "Cashier");
    state = TransactionEngine.prepareInvoiceForPayment(state, ids[1]!, "Cashier");
    state = TransactionEngine.prepareInvoiceForPayment(state, ids[1]!, "Cashier");
    expect(pendingPosOrders(state.orders, state.bills)).toHaveLength(2);
    expect(state.bills).toHaveLength(1);
    expect(state.bills[0]?.orderIds).toEqual([ids[1]]);
    expect(state.bills[0]?.orderIds).not.toContain(ids[0]);

    // Dispatch and settle the third using a simulated confirmed provider event.
    state = TransactionEngine.sendToKitchen(state, ids[2]!, "Cashier");
    state = TransactionEngine.prepareInvoiceForPayment(state, ids[2]!, "Cashier");
    const thirdInvoice = state.bills.find((bill) => bill.orderIds.includes(ids[2]!))!;
    const result = TransactionEngine.createPaymentIntent(state, thirdInvoice.id, {
      amount: thirdInvoice.total,
      method: "MPESA_PROMPT",
      provider: "M-Pesa STK",
      customerPhone: "0700000000",
      createdBy: "Cashier",
    });
    expect(result.intent?.status).toBe("AWAITING_CUSTOMER");
    state = TransactionEngine.confirmPaymentIntent(result.state, result.intent!.id, "TEST-REF-3");
    state = TransactionEngine.confirmPaymentIntent(state, result.intent!.id, "TEST-REF-3");

    expect(pendingPosOrders(state.orders, state.bills).map((o) => o.id)).toEqual([ids[0]]);
    expect(state.orders).toHaveLength(3);
    expect(state.bills).toHaveLength(2);
    expect(state.payments).toHaveLength(1);
    expect(state.receipts).toHaveLength(1);
    expect(state.orders.find((o) => o.id === ids[2])?.status).toBe("PAID");
    // The first order is still waiting to be billed.
    expect(state.bills.some((bill) => bill.orderIds.includes(ids[0]!))).toBe(false);
  });
});

describe("two-branch concurrent-order source isolation", () => {
  beforeEach(() => {
    setConfigurationRepositoryForTests(
      new ConfigurationRepository(createDefaultDemoPlatformState()),
    );
  });

  it("dispatches and bills Westlands without changing Ngong's held queue or invoice", () => {
    const draft = (branchId: string, branch: string, lineId: string): OrderDraft => ({
      tenantId: DEMO_TENANT_ID,
      branchId,
      branch,
      table: "01",
      customer: "Table 01",
      channel: "Dine-In",
      cashier: "Cashier",
      lines: [
        {
          id: lineId,
          productId: "p1",
          name: "Chicken Biryani",
          category: "Main Meals",
          quantity: 1,
          unitPrice: 1250,
          productionStation: "MAIN KITCHEN",
        },
      ],
    });
    let state = createEmptyTransactionState(DEMO_TENANT_ID);
    state = TransactionEngine.holdOrder(
      state,
      draft(DEMO_WESTLANDS_BRANCH_ID, "Westlands", "west-line"),
    );
    const westId = state.orders[0]!.id;
    state = TransactionEngine.holdOrder(
      state,
      draft(DEMO_NGONG_BRANCH_ID, "Ngong Road", "ngong-line"),
    );
    const ngongId = state.orders[0]!.id;
    const westOrders = () =>
      state.orders.filter((order) => order.branchId === DEMO_WESTLANDS_BRANCH_ID);
    const ngongOrders = () =>
      state.orders.filter((order) => order.branchId === DEMO_NGONG_BRANCH_ID);

    expect(pendingPosOrders(westOrders(), state.bills)).toHaveLength(1);
    expect(pendingPosOrders(ngongOrders(), state.bills)).toHaveLength(1);
    state = TransactionEngine.sendToKitchen(state, westId, "Westlands Cashier");
    state = TransactionEngine.prepareInvoiceForPayment(state, westId, "Westlands Cashier");
    expect(pendingPosOrders(westOrders(), state.bills)).toHaveLength(0);
    expect(pendingPosOrders(ngongOrders(), state.bills)).toHaveLength(1);
    expect(state.orders.find((order) => order.id === ngongId)?.status).toBe("HELD");
    expect(state.bills).toHaveLength(1);
    expect(state.bills[0]?.orderIds).toEqual([westId]);
    expect(state.bills[0]?.branchId).toBe(DEMO_WESTLANDS_BRANCH_ID);
  });
});

describe("default date on Invoices and Receipts", () => {
  // 01:30 and 04:00 in Nairobi on 9 November.
  const afterMidnight = new Date("2026-11-08T22:30:00Z");
  const atCutoff = new Date("2026-11-09T01:00:00Z");

  it("is still yesterday's business day after midnight, before the cutoff", () => {
    expect(branchBusinessToday(240, "Africa/Nairobi", afterMidnight)).toBe("2026-11-08");
  });

  it("moves to the new day at the cutoff", () => {
    expect(branchBusinessToday(240, "Africa/Nairobi", atCutoff)).toBe("2026-11-09");
  });

  it("uses the server's 4am cutoff when the branch has none", () => {
    expect(branchBusinessToday(undefined, "Africa/Nairobi", afterMidnight)).toBe("2026-11-08");
  });

  it("falls back instead of failing on a bad cutoff or timezone", () => {
    expect(branchBusinessToday(5_000, "Africa/Nairobi", afterMidnight)).toBe("2026-11-08");
    expect(branchBusinessToday("not a number", "Africa/Nairobi", atCutoff)).toBe("2026-11-09");
    expect(branchBusinessToday(240, "Not/AZone", afterMidnight)).toBe("2026-11-08");
  });
});
