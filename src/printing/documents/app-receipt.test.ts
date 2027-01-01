import { expect, it } from "vitest";
import { buildAppReceipt, minutesUntilReady } from "@/integrations/marketplace/app-receipt";
import type { NormalizedExternalOrder } from "@/integrations/types";
import { renderAppReceipt } from "@/printing/documents/app-receipt";
import { qrModules } from "@/printing/documents/approved-rich";
import { renderRichDocument } from "../../../printing-core/rich-render.mjs";

const order: NormalizedExternalOrder = {
  providerOrderId: "order-1",
  rawExternalReference: "AB12C",
  connectionId: "connection",
  externalStoreId: "store",
  orderType: "DELIVERY",
  createdAt: "2027-01-01T12:01:00Z",
  estimatedReadyAt: "2027-01-01T12:30:00Z",
  deliverBy: "2027-01-01T13:00:00Z",
  disposableItems: false,
  currency: "KES",
  customer: { name: "Test Customer", phone: "+254700000000", phoneCode: "12345678", isNew: true },
  delivery: {
    type: "RESTAURANT",
    providerManaged: false,
    address: "Sample Court, Test Road",
    doorNumber: "B12",
    handover: "Deliver to door",
    instructions: "Call at the gate",
    trackingUrl: "https://example.com/driver/start",
  },
  items: [
    {
      externalItemId: "stew",
      name: "Beef stew",
      quantity: 2,
      unitPrice: 750,
      total: 1500,
      modifiers: [
        {
          externalModifierId: "chapati",
          groupName: "Side choice",
          name: "2 Chapatis",
          quantity: 1,
          unitPrice: 150,
        },
      ],
      notes: "No chilli",
    },
  ],
  pricing: { subtotal: 1500, discounts: 0, taxes: 0, deliveryFee: 45, total: 1545 },
  payment: { externallyPaid: false, cashAmountDue: 1545 },
};
const shared = {
  orderId: "ORD-1",
  business: "Sample Kitchen",
  currency: "KES",
  timeZone: "Africa/Nairobi",
};

it("prints everything the app's own receipt shows, with the code that starts the delivery", () => {
  const receipt = buildAppReceipt(order, "Uber Eats");
  for (const paper of ["58mm", "80mm"] as const) {
    const { content, rich } = renderAppReceipt({ receipt, ...shared }, paper);
    const text = content.replace(/\s+/g, " ");
    for (const part of [
      "UBER EATS",
      "DELIVERY AB12C",
      "Test Customer",
      "New customer",
      "Disposable items: No",
      "Door / unit B12",
      "Sample Court, Test Road",
      "+254700000000",
      "Phone code 12345678",
      "[Deliver to door] Call at the gate",
      // The dish without its choice, and the choice for both of them.
      "2 x Beef stew 1,200.00",
      "Side choice 1 x 2 Chapatis 300.00",
      "NOTE: No chilli",
      "Subtotal 1,500.00",
      "Delivery fee 45.00",
      "CASH DUE KES 1,545.00",
      "Placed 1 Jan, 15:01",
      "Ready by 1 Jan, 15:30",
      "Deliver by 1 Jan, 16:00",
    ])
      expect(text).toContain(part);
    expect(rich!.blocks).toContainEqual(
      expect.objectContaining({ t: "qr", modules: qrModules("https://example.com/driver/start") }),
    );
    expect(renderRichDocument(rich!, paper === "80mm" ? 576 : 384).height).toBeGreaterThan(400);
  }
});

it("leaves out what the app didn't say, and never asks for money already paid", () => {
  const receipt = buildAppReceipt(
    {
      ...order,
      estimatedReadyAt: undefined,
      deliverBy: undefined,
      disposableItems: undefined,
      customer: {},
      delivery: { type: "PROVIDER", providerManaged: true },
      // An app that prices choices on their own, beside the dish.
      pricing: { ...order.pricing, subtotal: 1800 },
      payment: { externallyPaid: true },
    } as unknown as NormalizedExternalOrder,
    "Other App",
  );
  expect(receipt.items[0]).toMatchObject({ amount: 1500, choices: [{ amount: 300 }] });
  const { content, rich } = renderAppReceipt({ receipt, ...shared }, "80mm");
  expect(content).toMatch(/AMOUNT PAID\s+KES 1,545.00/);
  expect(content).not.toMatch(/CASH DUE|New customer|Disposable|Ready by|Deliver by|undefined/);
  expect(rich!.blocks.some((block) => block.t === "qr")).toBe(false);
});

it("shows every fee by name, and what the customer paid above the restaurant's total", () => {
  const receipt = buildAppReceipt(
    {
      ...order,
      pricing: {
        ...order.pricing,
        fees: [
          { label: "Delivery fee", amount: 100 },
          { label: "Small order fee", amount: 20 },
          { label: "Service fee", amount: 75 },
        ],
        customerPaid: 1695,
      },
      payment: { externallyPaid: true },
    },
    "Uber Eats",
  );
  const text = renderAppReceipt({ receipt, ...shared }, "80mm").content.replace(/\s+/g, " ");
  expect(text).toContain(
    "Subtotal 1,500.00 Delivery fee 100.00 Small order fee 20.00 Service fee 75.00 AMOUNT PAID KES 1,695.00",
  );
});

it("prints a code for the map only when there is no written address", () => {
  const mapUrl = "https://example.com/map";
  const codes = (delivery: object) =>
    renderAppReceipt(
      {
        receipt: buildAppReceipt(
          { ...order, delivery: { ...order.delivery, mapUrl, ...delivery } },
          "Uber Eats",
        ),
        ...shared,
      },
      "80mm",
    ).rich!.blocks.filter((block) => block.t === "qr");
  expect(codes({})).toHaveLength(1);
  const both = codes({ address: "" });
  expect(both).toHaveLength(2);
  expect(both[1]).toMatchObject({ modules: qrModules(mapUrl) });
});

it("counts the minutes until the app expects the food", () => {
  const now = Date.parse("2027-01-01T12:00:30Z");
  expect(minutesUntilReady("2027-01-01T12:30:00Z", now)).toBe(30);
  expect(minutesUntilReady("2027-01-01T12:00:00Z", now)).toBeUndefined();
  expect(minutesUntilReady(undefined, now)).toBeUndefined();
});
