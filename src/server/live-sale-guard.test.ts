import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEmptyTransactionState, TransactionEngine } from "@/lib/transaction-engine";
import type { OrderDraft, TransactionState } from "@/lib/transaction-engine";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID as tenantId,
  DEMO_WESTLANDS_BRANCH_ID as branchId,
} from "@/platform/demo/default-demo-data";
import { checkLiveSale, type SaleMenu } from "./live-sale-guard";

const item = (id: string, name: string, price: number | null, changes = {}) => ({
  id,
  name,
  currency: "KES",
  tax_rule_id: null,
  service_charge_applicable: 0,
  price_minor: price,
  payload_json: "{}",
  on_sale: 1,
  ...changes,
});
const menu: SaleMenu = {
  items: new Map(
    [
      item("mukimo", "Mukimo", 45000, { payload_json: '{"onlinePriceMinor":50000}' }),
      item("milk", "Milk", null),
      item("soup", "Soup", 20000, { on_sale: 0 }),
    ].map((row) => [row.id, row]),
  ),
  rules: [{ id: "vat", rule_type: "TAX", rate_bps: 1600, calculation_mode: "INCLUSIVE" }],
};
let platform: ReturnType<typeof createDefaultDemoPlatformState>;
let state: TransactionState;
const channelOf = (type: string) => platform.orderChannels.find((row) => row.channelType === type)!;
const line = (changes = {}) => ({
  id: "line-1",
  productId: "mukimo",
  name: "Mukimo",
  category: "SIDES",
  quantity: 2,
  unitPrice: 450,
  productionStation: "KITCHEN",
  ...changes,
});
const draft = (changes: Partial<OrderDraft> = {}): OrderDraft => ({
  tenantId,
  branchId,
  branch: branchId,
  customer: "Walk-in",
  channel: channelOf("TAKEAWAY").code,
  cashier: "Cashier",
  lines: [line()],
  ...changes,
});
const check = (value: OrderDraft, orderId?: string, action = "upsertAndSendKitchen") =>
  checkLiveSale(
    state,
    {
      tenantId,
      branchId,
      action,
      payload: { draft: value, ...(orderId ? { orderId } : {}) },
    },
    menu,
  ) as { draft: OrderDraft };

beforeEach(() => {
  platform = createDefaultDemoPlatformState();
  for (const row of platform.orderChannels) row.enabled = true;
  setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
  state = createEmptyTransactionState(tenantId);
});
afterEach(() => setConfigurationRepositoryForTests());

describe("a sale sent live", () => {
  it("is totalled by the server, whatever total or VAT was sent", () => {
    const checked = check(draft({ financialOverride: { subtotal: 1, tax: 0, total: 1 } }));
    expect(checked.draft.financialOverride).toMatchObject({
      total: 900,
      tax: 124.14,
      subtotal: 775.86,
    });
    const order = TransactionEngine.createOrder(state, checked.draft).orders[0]!;
    expect(order.total).toBe(900);
  });

  it("adds a rider's delivery charge to the total", () => {
    const checked = check(
      draft({
        delivery: {
          status: "UNASSIGNED",
          charge: { source: "ORDER", amountMinor: 25000, beneficiary: "RIDER" },
        },
      }),
    );
    expect(checked.draft.financialOverride?.total).toBe(1150);
    expect(checked.draft.financialOverride?.financialComponents).toMatchObject({
      deliveryChargeMinor: 25000,
      deliveryPayableMinor: 25000,
    });
  });

  it.each([
    ["a changed price", { unitPrice: 1 }, /price of Mukimo has changed/],
    ["a dish not on the menu", { productId: "ghost", name: "Ghost" }, /Ghost is no longer/],
    ["another dish's name", { name: "Lobster" }, /Lobster is no longer/],
    ["a dish without a price", { productId: "milk", name: "Milk", unitPrice: 0 }, /no price/],
    ["a dish taken off sale", { productId: "soup", name: "Soup", unitPrice: 200 }, /no longer/],
    ["no quantity", { quantity: 0 }, /whole quantity/],
    ["part of a dish", { quantity: 1.5 }, /whole quantity/],
    ["a negative quantity", { quantity: -1 }, /whole quantity/],
    ["10,000 of a dish", { quantity: 10_000 }, /whole quantity/],
  ])("is refused with %s", (_case, changes, message) => {
    expect(() => check(draft({ lines: [line(changes)] }))).toThrow(message);
  });

  it("uses the online price only on channels set to it", () => {
    const channel = channelOf("MARKETPLACE");
    platform.orderChannels = platform.orderChannels.map((row) =>
      row.id === channel.id ? { ...row, metadata: { ...row.metadata, useOnlinePrice: true } } : row,
    );
    setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
    const online = draft({ channel: channel.code, lines: [line({ unitPrice: 500 })] });
    expect(check(online).draft.financialOverride?.total).toBe(1000);
    expect(() => check(draft({ channel: channel.code }))).toThrow(/price of Mukimo/);
    expect(() => check(draft({ lines: [line({ unitPrice: 500 })] }))).toThrow(/price of Mukimo/);
  });

  it("is refused without items, on an unknown or switched-off channel, or without a table", () => {
    expect(() => check(draft({ lines: [] }))).toThrow(/at least one item/);
    expect(() => check(draft({ lines: [] }), undefined, "holdOrder")).not.toThrow();
    expect(() => check(draft({ channel: "NOPE" }))).toThrow(/order type/);
    const dineIn = channelOf("DINE_IN");
    platform.orderChannels = platform.orderChannels.map((row) =>
      row.id === dineIn.id ? { ...row, requiresTable: true } : row,
    );
    setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
    expect(() => check(draft({ channel: dineIn.code }))).toThrow(/table first/);
    if (platform.tables.some((row) => row.branchId === branchId && row.active))
      expect(() => check(draft({ channel: dineIn.code, table: "T99" }))).toThrow(/T99 is not/);
    platform.orderChannels = platform.orderChannels.map((row) => ({ ...row, enabled: false }));
    setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
    expect(() => check(draft())).toThrow(/switched off/);
  });

  it("keeps the price an open order was placed at when the menu changes afterwards", () => {
    const old = line({ unitPrice: 400 });
    state = TransactionEngine.createOrder(state, draft({ lines: [old] }));
    const order = state.orders[0]!;
    order.lines[0]!.sentAt = new Date().toISOString();
    const checked = check(
      draft({ lines: [{ ...order.lines[0]! }, line({ id: "l2", quantity: 1 })] }),
      order.id,
    );
    expect(checked.draft.financialOverride?.total).toBe(1250);
    // The same old price on a new line is not allowed.
    expect(() => check(draft({ lines: [line({ id: "l3", unitPrice: 400 })] }), order.id)).toThrow(
      /price of Mukimo/,
    );
  });

  it("charges the changed quantity when an order already in the kitchen is amended", () => {
    state = TransactionEngine.createOrder(
      state,
      draft({ lines: [line(), line({ id: "l2", quantity: 1 })] }),
    );
    state = TransactionEngine.sendToKitchen(state, state.orders[0]!.id, "Cashier");
    const order = state.orders[0]!;
    expect(order.lines.every((row) => row.sentAt)).toBe(true);
    const [first, second] = order.lines;
    const amended = (lines: OrderDraft["lines"]) =>
      TransactionEngine.amendKitchenOrder(
        state,
        order.id,
        check(draft({ lines }), order.id, "amendKitchenOrder").draft,
        "Supervisor",
      ).orders[0]!.total;
    expect(order.total).toBe(1350);
    expect(amended([{ ...first!, quantity: 3 }, { ...second! }])).toBe(1800);
    expect(amended([{ ...first!, quantity: 1 }, { ...second! }])).toBe(900);
    expect(amended([{ ...first! }])).toBe(900);
    expect(amended([])).toBe(0);
    // Every other command keeps what the kitchen was sent.
    const kept = check(draft({ lines: [{ ...first!, quantity: 9 }, { ...second! }] }), order.id);
    expect(kept.draft.financialOverride?.total).toBe(1350);
  });

  it("does not make a line free because the request calls it cancelled", () => {
    const checked = check(draft({ lines: [line({ productionStatus: "CANCELLED" })] }));
    expect(checked.draft.financialOverride?.total).toBe(900);
  });

  it("leaves a connected app's own prices and totals alone", () => {
    state = TransactionEngine.createOrder(state, draft({ lines: [line({ unitPrice: 333 })] }));
    const order = state.orders[0]!;
    order.externalSource = { connectionId: "x" } as NonNullable<typeof order.externalSource>;
    const sent = draft({
      lines: order.lines,
      financialOverride: { subtotal: 600, tax: 0, total: 600 },
    });
    expect(check(sent, order.id).draft.financialOverride?.total).toBe(600);
  });
});

describe("an M-Pesa code typed at the till", () => {
  const pay = (reference: string) =>
    checkLiveSale(
      state,
      {
        tenantId,
        branchId,
        action: "settleInvoice",
        payload: {
          input: {
            paymentMethodId: platform.paymentMethods.find((row) => /pesa/i.test(row.displayName))!
              .id,
            reference,
          },
        },
      },
      undefined,
    );
  it("needs only the last three characters", () => {
    for (const code of ["X", "9P", "9-P"]) expect(() => pay(code)).toThrow(/last 3 characters/);
    for (const code of ["9qp", "123", "X9QP", "tlu4k2x9qp"]) expect(() => pay(code)).not.toThrow();
  });
});
