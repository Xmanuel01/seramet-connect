import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuestExperienceService } from "@/guest/guest-service";
import { createDemoFixtureDatabase } from "@/server/database/local-development-database";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import type { SqliteD1TestDatabase } from "@/server/database/sqlite-test-adapter";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import { buildKitchenTickets, shouldShowKitchenOrder } from "@/kitchen/kds-model";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { authorizeSerametMutation, type ServerActor } from "@/lib/seramet-auth";
import { applyServerMutation } from "@/lib/seramet-repository";
import { TransactionEngine } from "@/lib/transaction-engine";
import { reviewGuestOrderSchema } from "@/guest/schemas";
import type { GuestCartInput, GuestServiceMode } from "@/guest/types";
const tenantId = "tenant-demo-mona",
  branchId = "branch-demo-westlands";
const actor = {
  id: "review-cashier",
  name: "Review Cashier",
  tenantId,
  branchId,
  role: "General Manager",
  branch: "Westlands",
  permissions: allPermissionCodes,
  assignedBranchIds: [branchId],
  assignedBranches: [{ id: branchId, name: "Westlands" }],
  branchScope: { type: "BRANCH", branchId },
  roleIds: [],
  salesTerminal: true,
} as ServerActor;
describe("QR orders require cashier review", () => {
  let db: SqliteD1TestDatabase,
    repo: D1AuthoritativeTransactionRepository,
    service: GuestExperienceService;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-21T12:00:00+03:00"));
    db = createDemoFixtureDatabase();
    await hydrateSeededTenantsForTests(db, {});
    repo = new D1AuthoritativeTransactionRepository(db);
    service = new GuestExperienceService(db, repo, "qr-review-test-capability-secret-long-enough");
  });
  afterEach(() => {
    db?.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  async function placed(mode: GuestServiceMode = "QR_TABLE") {
    const qr = await service.rotateQrToken(actor, {
      branchId,
      tableId: "table-demo-w-01",
      mode: "ORDERING_ENABLED",
    });
    const session = await service.createSession({
      restaurantSlug: "mona-swahili-demo",
      branchSlug: "westlands",
      sessionType: "QR",
      qrToken: qr.token,
    });
    const quote = await service.createQuote(session.token, {
      serviceMode: mode,
      items: [{ itemId: "menu-demo-biryani", quantity: 2 }],
    });
    const result = await service.submitOrder(session.token, {
      quoteId: quote.id,
      idempotencyKey: crypto.randomUUID(),
    });
    const state = await repo.loadState(tenantId);
    const order = state.orders.find(
      (row) => row.guestContext?.trackingReference === result.orderReference,
    )!;
    return { session, result, state, order };
  }
  async function prepared(orderId: string, items?: GuestCartInput["items"]) {
    const details = await service.guestOrderReviewDetails(actor, branchId, orderId);
    const base = {
      branchId,
      orderId,
      orderHash: details.orderHash,
      items: items ?? details.items,
      reason: "Cashier reviewed requested items",
      idempotencyKey: crypto.randomUUID(),
    };
    const preview = await service.reviewGuestOrder(actor, { ...base, decision: "PREVIEW" });
    return {
      ...base,
      decision: "ACCEPT" as const,
      priceHash: (preview as { priceHash: string }).priceHash,
    };
  }
  it("keeps pending QR requests off every KDS station", async () => {
    const { order } = await placed();
    expect(shouldShowKitchenOrder(order)).toBe(false);
    expect(buildKitchenTickets(order, [], [])).toEqual([]);
    await service.reviewGuestOrder(actor, await prepared(order.id));
    const accepted = (await repo.loadState(tenantId)).orders.find((row) => row.id === order.id)!;
    expect(shouldShowKitchenOrder(accepted)).toBe(true);
    expect(buildKitchenTickets(accepted, [], []).length).toBeGreaterThan(0);
  });
  it("preserves the prior waiter-review resume flow", async () => {
    const { state, order } = await placed();
    order.guestContext!.acceptancePolicy = "WAITER_REVIEW";
    const resumed = TransactionEngine.releaseHeldOrder(state, order.id, "Waiter");
    expect(resumed.orders.find((row) => row.id === order.id)!.status).toBe("OPEN");
  });
  it("rejects duplicate review items rather than assigning duplicate line ids", async () => {
    const { order } = await placed();
    await expect(
      prepared(order.id, [
        { itemId: "menu-demo-biryani", quantity: 1 },
        { itemId: "menu-demo-biryani", quantity: 2 },
      ]),
    ).rejects.toMatchObject({ status: 400 });
  });
  it("allows a consumed quote to be retried with a new caller key without a second order", async () => {
    const { session, result, order } = await placed();
    const repeated = await service.submitOrder(session.token, {
      quoteId: order.guestContext!.quoteId,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(repeated.orderReference).toBe(result.orderReference);
    expect((await repo.loadState(tenantId)).orders).toHaveLength(1);
  });
  it("rolls back acceptance if prices change at the atomic commit boundary", async () => {
    const { order } = await placed();
    const input = await prepared(order.id);
    const commit = repo.commitMutation.bind(repo);
    vi.spyOn(repo, "commitMutation").mockImplementationOnce(async (mutation) => {
      await db
        .prepare(
          "UPDATE menu_catalog_items SET selling_price_minor=123456 WHERE tenant_id=? AND id='menu-demo-biryani'",
        )
        .bind(tenantId)
        .run();
      return commit(mutation);
    });
    await expect(service.reviewGuestOrder(actor, input)).rejects.toMatchObject({ status: 409 });
    const next = await repo.loadState(tenantId);
    expect(next.orders.find((row) => row.id === order.id)!.status).toBe("HELD");
    expect(next.kitchenPrintObligations).toHaveLength(0);
  });
  it("rejects QR revocation between quote validation and order commit", async () => {
    const qr = await service.rotateQrToken(actor, {
      branchId,
      tableId: "table-demo-w-01",
      mode: "ORDERING_ENABLED",
    });
    const session = await service.createSession({
      restaurantSlug: "mona-swahili-demo",
      branchSlug: "westlands",
      sessionType: "QR",
      qrToken: qr.token,
    });
    const quote = await service.createQuote(session.token, {
      serviceMode: "QR_TABLE",
      items: [{ itemId: "menu-demo-biryani", quantity: 1 }],
    });
    const commit = repo.commitMutation.bind(repo);
    vi.spyOn(repo, "commitMutation").mockImplementationOnce(async (mutation) => {
      await db
        .prepare("UPDATE table_qr_tokens SET status='DISABLED' WHERE tenant_id=? AND id=?")
        .bind(tenantId, qr.id)
        .run();
      return commit(mutation);
    });
    await expect(
      service.submitOrder(session.token, {
        quoteId: quote.id,
        idempotencyKey: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await repo.loadState(tenantId)).orders).toHaveLength(0);
  });
  it("retains the delivery zone when staff review a direct delivery", async () => {
    const scoped = service as unknown as {
      profileByScope: (tenant: string, branch: string) => Promise<Record<string, unknown>>;
    };
    const original = scoped.profileByScope.bind(service);
    vi.spyOn(scoped, "profileByScope").mockImplementation(async (...args) => ({
      ...(await original(...args)),
      serviceConfiguration: { guestOrderAcceptancePolicy: "CASHIER_REVIEW" },
    }));
    const session = await service.createSession({
      restaurantSlug: "mona-swahili-demo",
      branchSlug: "westlands",
      sessionType: "WEB",
    });
    const menu = await service.publicMenu("mona-swahili-demo", "westlands", "DIRECT_DELIVERY");
    const zone = menu.deliveryZones![0]!;
    const quote = await service.createQuote(session.token, {
      serviceMode: "DIRECT_DELIVERY",
      deliveryZoneId: zone.id,
      items: [{ itemId: "menu-demo-biryani", quantity: 2 }],
    });
    const submitted = await service.submitOrder(session.token, {
      quoteId: quote.id,
      deliveryAddress: "Valid test delivery address",
      idempotencyKey: crypto.randomUUID(),
    });
    const order = (await repo.loadState(tenantId)).orders.find(
      (row) => row.guestContext?.trackingReference === submitted.orderReference,
    )!;
    await expect(service.reviewGuestOrder(actor, await prepared(order.id))).resolves.toMatchObject({
      status: "SENT_TO_KITCHEN",
    });
  });
  it("holds QR orders despite default auto acceptance and blocks ordinary POS bypasses", async () => {
    const { state, order, result, session } = await placed();
    expect(order).toMatchObject({
      status: "HELD",
      table: "T01",
      guestContext: { acceptancePolicy: "CASHIER_REVIEW" },
    });
    expect(state.kitchenPrintObligations?.filter((row) => row.orderId === order.id)).toHaveLength(
      0,
    );
    expect(() =>
      applyServerMutation(
        state,
        "recordCashPayment",
        {
          invoiceId: state.bills.find((bill) => bill.orderIds.includes(order.id))!.id,
          input: { amount: 1 },
        },
        actor,
      ),
    ).toThrow(/cashier review/);
    expect(() => TransactionEngine.sendToKitchen(state, order.id, actor.name)).toThrow(
      /Cashier acceptance/,
    );
    expect(() =>
      TransactionEngine.setProductionStationStatus(
        state,
        order.id,
        "MAIN",
        "PREPARING",
        actor.name,
      ),
    ).toThrow(/Cashier acceptance/);
    expect(() => TransactionEngine.prepareInvoiceForPayment(state, order.id, actor.name)).toThrow(
      /Cashier acceptance/,
    );
    expect(() => TransactionEngine.releaseHeldOrder(state, order.id, actor.name)).toThrow(
      /cashier review/,
    );
    expect(() =>
      TransactionEngine.updateOrderDraft(
        state,
        order.id,
        {
          ...order,
          guestContext: { ...order.guestContext!, reviewedAt: new Date().toISOString() },
        },
        actor.name,
      ),
    ).toThrow(/cashier review/);
    expect(await service.trackOrder(result.trackingToken)).toMatchObject({
      status: "ORDER_RECEIVED",
      paymentStatus: "AWAITING_REVIEW",
    });
    await expect(
      service.guestPaymentContext(session.token, result.trackingToken, "anything"),
    ).rejects.toMatchObject({ status: 409 });
  });
  it("accepts edits atomically, keeps the table, updates the invoice and queues one kitchen batch", async () => {
    const { order, result } = await placed();
    const input = await prepared(order.id, [{ itemId: "menu-demo-stew", quantity: 3 }]);
    expect(await service.reviewGuestOrder(actor, input)).toMatchObject({
      status: "SENT_TO_KITCHEN",
      duplicate: false,
    });
    const next = await repo.loadState(tenantId),
      updated = next.orders.find((row) => row.id === order.id)!;
    expect(updated.lines.map((line) => [line.productId, line.quantity])).toEqual([
      ["menu-demo-stew", 3],
    ]);
    expect(updated.table).toBe(order.table);
    expect(updated.guestContext).toMatchObject({
      reviewedById: actor.id,
      reviewDecision: "ACCEPT",
    });
    expect(next.bills.find((bill) => bill.orderIds.includes(order.id))!.total).toBe(updated.total);
    expect(
      next.kitchenPrintObligations?.filter((row) => row.orderId === order.id).length,
    ).toBeGreaterThan(0);
    expect(
      next.auditEvents.find(
        (row) => row.record === order.id && row.action === "Accepted guest order",
      ),
    ).toBeTruthy();
    expect((await service.trackOrder(result.trackingToken)).lines).toEqual([
      { name: "Mbuzi Stew and Chapati", quantity: 3 },
    ]);
    const count = next.kitchenPrintObligations!.length;
    expect(await service.reviewGuestOrder(actor, input)).toMatchObject({ duplicate: true });
    expect((await repo.loadState(tenantId)).kitchenPrintObligations).toHaveLength(count);
  });
  it("rejects the entire order and invoice without creating kitchen work", async () => {
    const { order, session, result: submitted } = await placed();
    const details = await service.guestOrderReviewDetails(actor, branchId, order.id);
    const result = await service.reviewGuestOrder(actor, {
      branchId,
      orderId: order.id,
      orderHash: details.orderHash,
      decision: "REJECT",
      reason: "Items unavailable",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(result.status).toBe("CANCELLED");
    const next = await repo.loadState(tenantId);
    expect(next.bills.find((bill) => bill.orderIds.includes(order.id))!.status).toBe("VOID");
    expect(next.kitchenPrintObligations?.filter((row) => row.orderId === order.id)).toHaveLength(0);
    await expect(
      service.guestPaymentContext(session.token, submitted.trackingToken, "anything"),
    ).rejects.toMatchObject({ status: 409, message: "This order cannot accept payment" });
  });
  it("supports QR takeaway at in-restaurant prices and rejects other QR channels", async () => {
    const { session, order } = await placed("PICKUP");
    expect(order).toMatchObject({
      status: "HELD",
      table: "T01",
      guestContext: { serviceMode: "PICKUP", acceptancePolicy: "CASHIER_REVIEW" },
    });
    for (const serviceMode of ["DIRECT_DELIVERY", "KIOSK", "WEB_ORDER"] as const)
      await expect(
        service.createQuote(session.token, {
          serviceMode,
          items: [{ itemId: "menu-demo-biryani", quantity: 1 }],
        }),
      ).rejects.toMatchObject({ status: 403 });
  });
  it("excludes menu items assigned only to a different branch", async () => {
    await db
      .prepare(
        "INSERT INTO menu_item_branch_settings (tenant_id,branch_id,menu_item_id,available,updated_at) VALUES (?,?,'menu-demo-juice',1,?)",
      )
      .bind(tenantId, "branch-demo-ngong-road", new Date().toISOString())
      .run();
    const menu = await service.publicMenu("mona-swahili-demo", "westlands", "QR_TABLE");
    expect(menu.items.some((item) => item.id === "menu-demo-juice")).toBe(false);
    expect(menu.items.some((item) => item.id === "menu-demo-biryani")).toBe(true);
  });
  it("shows cancellation if a guest cancels while waiting for review", async () => {
    const { session, result } = await placed();
    await service.cancelGuestOrder(session.token, result.trackingToken, "Changed my mind");
    expect((await service.trackOrder(result.trackingToken)).status).toBe("CANCELLED");
    await expect(
      service.guestPaymentContext(session.token, result.trackingToken, "anything"),
    ).rejects.toMatchObject({
      status: 403,
      message: "Order does not belong to this guest session",
    });
  });
  it("serializes competing caller keys for the same quote", async () => {
    const qr = await service.rotateQrToken(actor, {
      branchId,
      tableId: "table-demo-w-01",
      mode: "ORDERING_ENABLED",
    });
    const session = await service.createSession({
      restaurantSlug: "mona-swahili-demo",
      branchSlug: "westlands",
      sessionType: "QR",
      qrToken: qr.token,
    });
    const quote = await service.createQuote(session.token, {
      serviceMode: "QR_TABLE",
      items: [{ itemId: "menu-demo-biryani", quantity: 1 }],
    });
    const results = await Promise.allSettled([
      service.submitOrder(session.token, {
        quoteId: quote.id,
        idempotencyKey: crypto.randomUUID(),
      }),
      service.submitOrder(session.token, {
        quoteId: quote.id,
        idempotencyKey: crypto.randomUUID(),
      }),
    ]);
    expect(results.some((result) => result.status === "fulfilled")).toBe(true);
    expect((await repo.loadState(tenantId)).orders).toHaveLength(1);
  });
  it("checks permissions, branch and trusted server pricing", async () => {
    const { order } = await placed();
    await expect(
      service.pendingOrderReviews({ ...actor, permissions: [] }, branchId),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      service.pendingOrderReviews({ ...actor, salesTerminal: false }, branchId),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      service.guestOrderReviewDetails(actor, "branch-demo-ngong-road", order.id),
    ).rejects.toMatchObject({ status: 403 });
    expect(() => authorizeSerametMutation(actor, "commitGuestOrderReview")).toThrow(
      /Unknown transaction action/,
    );
    expect(
      reviewGuestOrderSchema.safeParse({
        branchId,
        orderId: order.id,
        orderHash: "hash",
        decision: "ACCEPT",
        reason: "Review",
        idempotencyKey: crypto.randomUUID(),
        total: 1,
      }).success,
    ).toBe(false);
  });
  it("requires a fresh preview when menu pricing changes", async () => {
    const { order } = await placed();
    const input = await prepared(order.id);
    await db
      .prepare(
        "UPDATE menu_catalog_items SET selling_price_minor=123456 WHERE tenant_id=? AND id='menu-demo-biryani'",
      )
      .bind(tenantId)
      .run();
    await expect(service.reviewGuestOrder(actor, input)).rejects.toMatchObject({ status: 409 });
    expect((await repo.loadState(tenantId)).orders.find((row) => row.id === order.id)!.status).toBe(
      "HELD",
    );
  });
  it("lets only one of two cashiers accept the same order", async () => {
    const { order } = await placed();
    const input = await prepared(order.id);
    const results = await Promise.allSettled([
      service.reviewGuestOrder(actor, input),
      service.reviewGuestOrder(
        { ...actor, id: "second-cashier" },
        { ...input, idempotencyKey: crypto.randomUUID() },
      ),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const next = await repo.loadState(tenantId);
    expect(
      next.auditEvents.filter(
        (row) => row.record === order.id && row.action === "Accepted guest order",
      ),
    ).toHaveLength(1);
  });
});
