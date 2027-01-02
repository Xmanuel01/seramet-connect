import { expect, it } from "vitest";
import { buildAppReceipt, minutesUntilReady } from "@/integrations/marketplace/app-receipt";
import type { NormalizedExternalOrder } from "@/integrations/types";
import { renderAppReceipt } from "@/printing/documents/app-receipt";
import { renderOrderTicket } from "@/printing/documents/approved";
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
      "Uber Eats DELIVERY AB12C",
      "Test Customer",
      "New customer",
      "Disposable items: No",
      "B12",
      "Sample Court, Test Road",
      "+254700000000",
      "Phone code: 12345678",
      "Instructions: [ Deliver to door ] Call at the gate",
      // The dish without its choice, and the choice for both of them.
      "2 x Beef stew KES 1,200.00",
      "Side choice 1x 2 Chapatis KES 300.00",
      "Note: No chilli",
      "Subtotal KES 1,500.00",
      "Delivery Fee KES 45.00",
      "Cash Due KES 1,545.00",
      "Placed at January 1, 3:01 PM",
      "Deliver by January 1, 4:00 PM",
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
  expect(content).toMatch(/Amount paid\s+KES 1,545.00/);
  expect(content).not.toMatch(/Cash Due|New customer|Disposable|SCHEDULED|Deliver by|undefined/);
  expect(rich!.blocks.some((block) => block.t === "qr")).toBe(false);
});

it("prints the provider building and address on separate lines and both distinct delivery codes", () => {
  const mapUrl =
    "https://www.google.com/maps/search/?api=1&query=Delivery+address&query_place_id=sample-place";
  const receipt = buildAppReceipt(
    {
      ...order,
      delivery: {
        ...order.delivery,
        address: "Test Court",
        addressLines: ["Test Court"],
        addressIsComplete: false,
        instructions: "Call at the gate\nMeet outside",
        mapUrl,
      },
    },
    "Uber Eats",
  );
  for (const paper of ["58mm", "80mm"] as const) {
    const fallback = renderAppReceipt({ receipt, ...shared }, paper);
    expect(fallback.content).toContain("Test Court");
    expect(fallback.content.replace(/\s+/g, " ")).toContain("Call at the gate Meet outside");
    expect(fallback.content.replace(/\s+/g, " ")).toContain("Written address not supplied by app");
    expect(fallback.rich!.blocks.filter((block) => block.t === "qr")).toEqual([
      expect.objectContaining({ modules: qrModules(mapUrl) }),
      expect.objectContaining({ modules: qrModules(order.delivery.trackingUrl!) }),
    ]);
    const resolved = renderAppReceipt(
      { receipt, ...shared, resolvedPlace: { name: "Test Court", address: "Test Road, Nairobi" } },
      paper,
    );
    expect(resolved.content).toContain("Google Maps address:");
    expect(resolved.content).toContain("Test Road, Nairobi");
    expect(resolved.content).not.toContain("Written address not supplied");
    expect(resolved.content.match(/Test Court/g)).toHaveLength(1);
    expect(resolved.rich!.blocks).toContainEqual(
      expect.objectContaining({ t: "text", runs: [{ s: "title", text: "KES 1,545.00" }] }),
    );
    expect(renderRichDocument(resolved.rich!, paper === "80mm" ? 576 : 384).height).toBeGreaterThan(
      400,
    );
    expect(receipt.address).toBe("Test Court");
  }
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
    "Subtotal KES 1,500.00 Delivery Fee KES 100.00 Small Order Fee KES 20.00 Service Fee KES 75.00 Amount paid KES 1,695.00",
  );
});

it("says when the customer wants an order placed for later", () => {
  const receipt = buildAppReceipt(
    {
      ...order,
      scheduledFor: "2027-01-01T15:00:00Z",
      scheduledUntil: "2027-01-01T15:30:00Z",
    },
    "Uber Eats",
  );
  const { content, rich } = renderAppReceipt({ receipt, ...shared }, "80mm");
  expect(content).toContain("SCHEDULED\nJanuary 1, 6:00 PM - 6:30 PM");
  expect(JSON.stringify(rich)).toContain("January 1, 6:00 PM - 6:30 PM");
});

it("counts the minutes until the app expects the food", () => {
  const now = Date.parse("2027-01-01T12:00:30Z");
  expect(minutesUntilReady("2027-01-01T12:30:00Z", now)).toBe(30);
  expect(minutesUntilReady("2027-01-01T12:00:00Z", now)).toBeUndefined();
  expect(minutesUntilReady(undefined, now)).toBeUndefined();
});

it("prints the time slot of a scheduled order on the kitchen ticket", () => {
  const ticket = (scheduledFor?: string) =>
    renderOrderTicket(
      {
        station: "KITCHEN",
        status: "NEW",
        orderNumber: "47",
        date: "01 Jan 2027",
        time: "5:32 PM",
        ...(scheduledFor ? { scheduledFor } : {}),
        lines: [{ name: "Naan", quantity: 9 }],
        requestedBy: "Cashier",
      },
      { paper: "80mm" },
    );
  const slot = "Fri, Jan 1, 6:00 PM - 6:30 PM";
  expect(ticket(slot).content).toContain(`SCHEDULED: ${slot}`);
  expect(JSON.stringify(ticket(slot).rich)).toContain(`SCHEDULED: ${slot}`);
  expect(ticket().content).not.toContain("SCHEDULED");
});
