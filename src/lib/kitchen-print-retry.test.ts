import { beforeEach, describe, expect, it } from "vitest";
import {
  AUTOMATIC_KOT_RETRY_REASON,
  KOT_RELEASE_WINDOW_MS,
  TransactionEngine,
  createEmptyTransactionState,
  type KitchenPrintObligation,
  type TransactionOrder,
  type TransactionLine,
} from "@/lib/transaction-engine";
import { kitchenSweepPlan, UNCLAIMED_KOT_AFTER_MS } from "@/hooks/use-kitchen-print-sweeper";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";

// The audit trail names the ticket's branch, so the branch must exist.
beforeEach(() =>
  setConfigurationRepositoryForTests(new ConfigurationRepository(createDefaultDemoPlatformState())),
);

const settledAt = "2027-01-02T10:36:08.892Z";
const later = Date.parse(settledAt) + KOT_RELEASE_WINDOW_MS + 1;

const meal: TransactionLine = {
  id: "food-line",
  name: "Test meal",
  category: "Food",
  quantity: 1,
  unitPrice: 100,
  productionStation: "KITCHEN",
  productionStatus: "NEW",
};
const drink: TransactionLine = {
  ...meal,
  id: "bar-line",
  name: "Test drink",
  productionStation: "BAR",
};
const paidOrder = (id: string, lines: TransactionLine[] = [meal]): TransactionOrder => ({
  id,
  tenantId: DEMO_TENANT_ID,
  branchId: DEMO_WESTLANDS_BRANCH_ID,
  branch: "Westlands",
  customer: "Disposable",
  channel: "QR",
  cashier: "cashier",
  status: "PAID",
  paymentStatus: "PAID",
  createdAt: settledAt,
  updatedAt: settledAt,
  businessDate: "2027-01-02",
  lines,
  subtotal: 100,
  tax: 0,
  total: 100,
});
function ticket(patch: Partial<KitchenPrintObligation> = {}): KitchenPrintObligation {
  return {
    id: "KOT:ORD-00059:ORIGINAL:KITCHEN",
    tenantId: DEMO_TENANT_ID,
    branchId: DEMO_WESTLANDS_BRANCH_ID,
    branch: "Westlands",
    orderId: "ORD-00059",
    station: "KITCHEN",
    sourceId: "ORD-00059",
    kind: "ORIGINAL",
    lines: [meal],
    status: "UNCERTAIN",
    createdAt: "2027-01-02T10:36:05.051Z",
    updatedAt: settledAt,
    claimedBy: "cashier",
    claimToken: "claim-1",
    claimedAt: "2027-01-02T10:36:06.871Z",
    completedAt: settledAt,
    failureReason: "The print app on this till didn't answer",
    ...patch,
  };
}

function stateWith(item: KitchenPrintObligation) {
  return {
    ...createEmptyTransactionState(DEMO_TENANT_ID),
    kitchenPrintObligations: [item],
    orders: [paidOrder(item.orderId)],
  };
}

describe("a kitchen ticket Seramet proved unsent goes back to print", () => {
  it("returns to waiting, unclaimed, marked as an automatic retry", () => {
    const next = TransactionEngine.releaseUnsentKitchenPrint(
      stateWith(ticket()),
      "KOT:ORD-00059:ORIGINAL:KITCHEN",
      DEMO_WESTLANDS_BRANCH_ID,
      "till",
      later,
    );
    const item = next.kitchenPrintObligations![0]!;
    expect(item).toMatchObject({
      status: "PENDING",
      reviewReason: AUTOMATIC_KOT_RETRY_REASON,
      automaticRetries: 1,
    });
    expect(item.claimToken).toBeUndefined();
    expect(item.claimedBy).toBeUndefined();
  });

  it("refuses while an approval may still be released, and after two retries", () => {
    const release = (item: KitchenPrintObligation, at = later) =>
      TransactionEngine.releaseUnsentKitchenPrint(
        stateWith(item),
        item.id,
        DEMO_WESTLANDS_BRANCH_ID,
        "till",
        at,
      );
    expect(() => release(ticket(), Date.parse(settledAt) + 60_000)).toThrow(
      /may still be released/,
    );
    expect(() => release(ticket({ automaticRetries: 2 }))).toThrow(/already retried/);
  });

  it("never retries a ticket that printed, is waiting, or the branch PC printed", () => {
    const release = (item: KitchenPrintObligation) =>
      TransactionEngine.releaseUnsentKitchenPrint(
        stateWith(item),
        item.id,
        DEMO_WESTLANDS_BRANCH_ID,
        "till",
        later,
      );
    expect(() => release(ticket({ status: "BRIDGE_ACCEPTED" }))).toThrow(/uncertain/);
    expect(() => release(ticket({ status: "PENDING" }))).toThrow(/uncertain/);
    expect(() => release(ticket({ status: "CLAIMED" }))).toThrow(/uncertain/);
    expect(() => release(ticket({ claimToken: "local:KOT:ORD-1" }))).toThrow(/branch PC/);
    expect(() =>
      TransactionEngine.releaseUnsentKitchenPrint(
        stateWith(ticket()),
        "KOT:ORD-00059:ORIGINAL:KITCHEN",
        "another-branch",
        "till",
        later,
      ),
    ).toThrow(/not available/);
  });
});

describe("what a till does on one sweep", () => {
  const today = "2027-01-02";
  const plan = (obligations: KitchenPrintObligation[], now: number, refused = new Map()) =>
    kitchenSweepPlan({
      obligations,
      orders: [
        { ...paidOrder("ORD-00059"), status: "SENT_TO_KITCHEN" },
        paidOrder("ORD-00045"),
        { ...paidOrder("ORD-00070"), status: "SERVED" },
      ],
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      today,
      businessDateOf: (iso) => iso.slice(0, 10),
      now,
      refusedAt: refused,
    });

  it("prints an unclaimed ticket, even for a paid order, once no till has taken it", () => {
    const waiting = ticket({
      id: "QR",
      orderId: "ORD-00045",
      status: "PENDING",
      createdAt: "2027-01-02T10:00:00.000Z",
      updatedAt: "2027-01-02T10:00:00.000Z",
    });
    const opened = Date.parse(waiting.updatedAt);
    expect(plan([waiting], opened + 5_000).print).toHaveLength(0);
    expect(plan([waiting], opened + UNCLAIMED_KOT_AFTER_MS).print.map((t) => t.id)).toEqual(["QR"]);
  });

  it("asks to retry an uncertain ticket only after its approvals expired", () => {
    expect(plan([ticket()], Date.parse(settledAt) + 30_000).retry).toHaveLength(0);
    const abandoned = ticket({ status: "CLAIMED" });
    expect(plan([abandoned], later).retry).toHaveLength(0);
    expect(plan([abandoned], Date.parse(settledAt) + 300000).retry).toHaveLength(1);
    expect(plan([ticket()], later).retry).toHaveLength(1);
    // Refused a moment ago (not proven unsent): left for a manager for now.
    expect(plan([ticket()], later, new Map([[ticket().id, later - 1_000]])).retry).toHaveLength(0);
  });

  it("leaves yesterday's tickets, served orders and the branch PC's tickets alone", () => {
    const old = ticket({ id: "old", createdAt: "2027-01-01T10:00:00.000Z" });
    const served = ticket({ id: "served", orderId: "ORD-00070" });
    const onPc = ticket({ id: "pc", claimToken: "local:pc" });
    const result = plan([old, served, onPc], later);
    expect(result.retry).toHaveLength(0);
    expect(result.print).toHaveLength(0);
  });
});

describe("paid-order kitchen fulfillment overrides automatic print eligibility", () => {
  const paid = paidOrder("ORD-00059", [{ ...meal, productionStatus: "READY" }, drink]);
  const food = ticket({ status: "PENDING" });
  const bar = ticket({ id: "bar", station: "BAR", lines: [drink], status: "PENDING" });
  const sweep = (orders: TransactionOrder[], obligations: KitchenPrintObligation[]) =>
    kitchenSweepPlan({
      orders,
      obligations,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      today: "2027-01-02",
      businessDateOf: (iso) => iso.slice(0, 10),
      now: later,
      refusedAt: new Map(),
    });
  it("does not print a ready prepaid food ticket but prints the unprepared bar ticket", () => {
    expect(sweep([paid], [food, bar]).print.map((t) => t.id)).toEqual(["bar"]);
    expect(sweep([paid], [ticket()]).retry).toHaveLength(0);
    expect(sweep([], [food, bar]).print).toHaveLength(0);
  });
  it("leaves a mixed ready/unprepared original slip and a removed line for human review", () => {
    const mixed = ticket({ status: "PENDING", lines: [meal, drink] });
    expect(sweep([paid], [mixed]).print).toHaveLength(0);
    expect(sweep([paidOrder("ORD-00059", [drink])], [food]).print).toHaveLength(0);
  });
  it("rejects a stale automatic claim and retry authoritatively, but allows deliberate print", () => {
    const state = { ...stateWith(food), orders: [paid] };
    expect(() =>
      TransactionEngine.claimKitchenPrintObligation(
        state,
        food.id,
        food.branchId,
        "till",
        "stale",
        true,
      ),
    ).toThrow(/fulfillment requires review/);
    expect(
      TransactionEngine.claimKitchenPrintObligation(
        state,
        food.id,
        food.branchId,
        "manager",
        "deliberate",
      ).kitchenPrintObligations![0]!.status,
    ).toBe("CLAIMED");
    const uncertain = { ...stateWith(ticket()), orders: [paid] };
    expect(() =>
      TransactionEngine.releaseUnsentKitchenPrint(uncertain, food.id, food.branchId, "till", later),
    ).toThrow(/fulfillment requires review/);
  });
  it("does not confuse the old ready quantity with a new addition", () => {
    const addition = ticket({ kind: "ADDITION", status: "PENDING" });
    const oldReady = paidOrder("ORD-00059", [
      {
        ...meal,
        productionStatus: "READY",
        productionReadyAt: "2027-01-02T10:00:00Z",
      },
    ]);
    expect(sweep([oldReady], [addition]).print).toEqual([addition]);
  });
});
