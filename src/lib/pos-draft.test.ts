import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPosDrafts,
  posDraftKey,
  readPosDeliveryContact,
  readPosDraft,
  writePosDeliveryContact,
  writePosDraft,
} from "./pos-draft";
afterEach(() => vi.unstubAllGlobals());
describe("safe cashier draft recovery", () => {
  it("isolates tenant/branch/cashier/device, allowlists values and clears on logout", () => {
    const data: Record<string, string> = {};
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => data[key] ?? null,
      setItem: (key: string, value: string) => {
        data[key] = value;
      },
      removeItem: (key: string) => {
        delete data[key];
      },
    });
    const key = posDraftKey("tenant", "branch", "cashier", "device");
    const draft = {
      lines: { meal: 2 },
      itemNotes: { meal: "No onion" },
      kitchenNote: "Separate sauce",
      activeOrderId: "order",
      selectedTableNo: "12",
      orderSource: "dine",
      customerId: "customer-id",
      savedAt: Date.now(),
      pin: "never-store",
      accessToken: "never-store",
    };
    writePosDraft(key, draft);
    expect(readPosDraft(key)).toMatchObject({ lines: { meal: 2 }, kitchenNote: "Separate sauce" });
    expect(data[key]).not.toContain("never-store");
    expect(readPosDraft(posDraftKey("tenant", "other", "cashier", "device"))).toBeNull();
    expect(readPosDraft(posDraftKey("tenant", "branch", "other", "device"))).toBeNull();
    expect(readPosDraft(posDraftKey("tenant", "branch", "cashier", "other"))).toBeNull();
    // Use a Storage-shaped fixture for key enumeration.
    vi.stubGlobal(
      "sessionStorage",
      Object.assign(data, {
        removeItem: (name: string) => {
          delete data[name];
        },
      }),
    );
    clearPosDrafts();
    expect(data[key]).toBeUndefined();
  });
  it("storage denial cannot crash a mounted POS", () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("denied");
      },
    });
    expect(readPosDraft("fixture")).toBeNull();
    expect(() => clearPosDrafts()).not.toThrow();
  });
  it("keeps app order details in the draft and customer contacts in memory only", () => {
    const data: Record<string, string> = {};
    vi.stubGlobal(
      "sessionStorage",
      Object.assign(data, {
        getItem: (name: string) => data[name] ?? null,
        setItem: (name: string, value: string) => {
          data[name] = value;
        },
        removeItem: (name: string) => {
          delete data[name];
        },
      }),
    );
    const key = posDraftKey("tenant", "branch", "cashier", "device");
    writePosDraft(key, {
      lines: { meal: 1 },
      itemNotes: {},
      kitchenNote: "",
      activeOrderId: null,
      selectedTableNo: null,
      orderSource: "uber",
      customerId: null,
      savedAt: Date.now(),
      appDetails: {
        appOrderNumber: "87T",
        dueOnDelivery: "544",
        appReadyBy: "",
        deliveryCharge: { amountMinor: 10_000, beneficiary: "RIDER", source: "ORDER" },
      },
    });
    writePosDeliveryContact(key, {
      orderId: null,
      recipientName: "Amina",
      address: "Kipro Centre",
      phone: "0700000000",
      doorNumber: "4B",
    });
    expect(readPosDraft(key)?.appDetails).toMatchObject({
      appOrderNumber: "87T",
      dueOnDelivery: "544",
      deliveryCharge: { amountMinor: 10_000 },
    });
    expect(readPosDeliveryContact(key)).toMatchObject({ recipientName: "Amina", doorNumber: "4B" });
    expect(data[key]).not.toContain("Amina");
    expect(data[key]).not.toContain("0700000000");
    clearPosDrafts();
    expect(readPosDeliveryContact(key)).toBeNull();
  });
  it("leaves empty app details out of the saved cart", () => {
    const data: Record<string, string> = {};
    vi.stubGlobal("sessionStorage", {
      getItem: (name: string) => data[name] ?? null,
      setItem: (name: string, value: string) => {
        data[name] = value;
      },
    });
    const key = posDraftKey("tenant", "branch", "cashier", "device");
    writePosDraft(key, {
      lines: {},
      itemNotes: {},
      kitchenNote: "",
      activeOrderId: null,
      selectedTableNo: null,
      orderSource: "dine",
      customerId: null,
      savedAt: Date.now(),
      appDetails: { appOrderNumber: "", dueOnDelivery: "", appReadyBy: "" },
    });
    expect(Object.keys(JSON.parse(data[key]!))).not.toContain("appDetails");
  });
  it("drops malformed app details but keeps the rest of the cart", () => {
    const key = posDraftKey("tenant", "branch", "cashier", "device");
    vi.stubGlobal("sessionStorage", {
      getItem: () =>
        JSON.stringify({
          lines: { meal: 1 },
          itemNotes: {},
          kitchenNote: "",
          activeOrderId: null,
          selectedTableNo: null,
          orderSource: "uber",
          customerId: null,
          savedAt: Date.now(),
          appDetails: { appOrderNumber: 5, dueOnDelivery: "", appReadyBy: "" },
        }),
    });
    const draft = readPosDraft(key);
    expect(draft?.lines).toEqual({ meal: 1 });
    expect(draft?.appDetails).toBeUndefined();
  });
});
