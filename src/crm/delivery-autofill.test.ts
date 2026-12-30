import { describe, expect, it } from "vitest";
import {
  describesCustomer,
  fillFromCustomer,
  savedDeliveryCharge,
  type DeliveryFields,
} from "@/crm/delivery-autofill";
import { deliverySettingsSchema } from "@/delivery/delivery-charge";

const settings = deliverySettingsSchema.parse({
  fulfilment: "RESTAURANT",
  beneficiary: "RIDER",
  allowManual: false,
  allowOrderAmount: true,
  rates: [],
});
const empty: DeliveryFields = {
  name: "",
  phone: "",
  address: "",
  doorNumber: "",
  charge: undefined,
};
const amina = {
  id: "a",
  customerCode: "CUS-A",
  displayName: "Amina Otieno",
  phone: "0712345678",
  delivery: { address: "Kipro Centre", doorNumber: "4B", deliveryAmountMinor: 15_000 },
};
const baraka = { id: "b", customerCode: "CUS-B", displayName: "Baraka", phone: "0722000111" };

describe("filling the delivery form from a saved customer", () => {
  it("fills everything, replacing the letters typed to find them", () => {
    expect(fillFromCustomer({ ...empty, name: "ami" }, null, amina, settings, "b1")).toEqual({
      name: "Amina Otieno",
      phone: "0712345678",
      address: "Kipro Centre",
      doorNumber: "4B",
      charge: { source: "ORDER", amountMinor: 15_000, beneficiary: "RIDER" },
    });
  });

  it("leaves nothing of the first customer behind when another is picked", () => {
    const first = fillFromCustomer(empty, null, amina, settings, "b1");
    expect(fillFromCustomer(first, first, baraka, settings, "b1")).toEqual({
      ...empty,
      name: "Baraka",
      phone: "0722000111",
    });
  });

  it("keeps an address typed for this order without the saved door or amount", () => {
    const filled = fillFromCustomer({ ...empty, address: "Office" }, null, amina, settings, "b1");
    expect(filled).toMatchObject({ address: "Office", doorNumber: "", charge: undefined });
  });

  it("uses a configured rate where amounts can't be typed, unless two rates match", () => {
    const rate = (id: string) => ({ id, label: id, amountMinor: 15_000, branchIds: [] });
    const fixed = { ...settings, allowOrderAmount: false, rates: [rate("near")] };
    expect(savedDeliveryCharge(fixed, "b1", 15_000)).toMatchObject({
      source: "RATE",
      rateId: "near",
    });
    expect(savedDeliveryCharge(fixed, "b1", 9_000)).toBeUndefined();
    expect(
      savedDeliveryCharge({ ...fixed, rates: [rate("near"), rate("far")] }, "b1", 15_000),
    ).toBeUndefined();
  });

  it("notices when somebody else is typed over the picked customer", () => {
    expect(describesCustomer(amina, { name: "amina otieno", phone: "" })).toBe(true);
    expect(describesCustomer(amina, { name: "Amina's office", phone: "0712 345 678" })).toBe(true);
    expect(describesCustomer(amina, { name: "Brian", phone: "0799999999" })).toBe(false);
  });
});
