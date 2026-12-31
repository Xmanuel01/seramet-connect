import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CrmService } from "@/crm/crm-service";
import type { ServerActor } from "@/lib/seramet-auth";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { createDefaultDemoPlatformState } from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";

const tenantId = "tenant-demo-mona";
const branchId = "branch-demo-westlands";
const phonePolicy = {
  defaultCallingCode: "254",
  nationalPrefix: "0",
  minNationalDigits: 10,
  maxNationalDigits: 15,
};

function actor(codes: readonly string[] = allPermissionCodes): ServerActor {
  return {
    id: "user-demo-emmanuel-obiambo",
    name: "Cashier",
    tenantId,
    roleIds: ["manager"],
    permissions: [...codes],
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: branchId }],
    branchScope: { type: "BRANCH", branchId },
    branchId,
    branch: branchId,
    role: "Manager",
  };
}

describe("delivery customers kept for the next order", () => {
  let db: SqliteD1TestDatabase;
  let crm: CrmService;

  beforeEach(() => {
    setConfigurationRepositoryForTests(
      new ConfigurationRepository(createDefaultDemoPlatformState()),
    );
    db = createMigratedTestDatabase();
    db.sqlite.exec(readFileSync(resolve(process.cwd(), "migrations", "seed", "demo.sql"), "utf8"));
    crm = new CrmService(db, actor(), phonePolicy);
  });

  it("keeps the delivery amount given when a customer is added, and shows it on their profile", async () => {
    const created = await crm.createCustomer({
      displayName: "Wanjiru",
      location: "Kilimani",
      deliveryAmountMinor: 25_000,
      createdSource: "SERAMET_CRM_UI",
    });
    const delivery = { address: "Kilimani", deliveryAmountMinor: 25_000 };
    const found = await crm.searchCustomers({ query: "Wanjiru", branchId });
    expect(found.customers[0]).toMatchObject({ delivery });
    expect((await crm.customerProfile(created.id)).delivery).toEqual(delivery);
    // Staff who may not see contact details do not see where a customer lives either.
    const hidden = new CrmService(
      db,
      actor(allPermissionCodes.filter((code) => code !== permissions.crmCustomerContactView)),
      phonePolicy,
    );
    expect((await hidden.customerProfile(created.id)).delivery).toBeUndefined();
  });

  it("adds a new delivery customer by phone and finds them with their details", async () => {
    const saved = await crm.saveDeliveryDetails({
      displayName: "Amina Otieno",
      phone: "0712 345 678",
      address: "Kipro Centre, Westlands",
      doorNumber: "4B",
      deliveryAmountMinor: 10_000,
    });
    expect(saved.saved).toBe(true);
    const found = await crm.searchCustomers({ query: "0712345678", branchId });
    expect(found.customers).toHaveLength(1);
    expect(found.customers[0]).toMatchObject({
      displayName: "Amina Otieno",
      delivery: {
        address: "Kipro Centre, Westlands",
        doorNumber: "4B",
        deliveryAmountMinor: 10_000,
      },
    });
  });

  it("updates the same customer on their next order instead of adding another", async () => {
    await crm.saveDeliveryDetails({ displayName: "Amina", phone: "0712345678", doorNumber: "4B" });
    await crm.saveDeliveryDetails({
      displayName: "Amina",
      phone: "+254712345678",
      address: "Piedmont Plaza",
      doorNumber: "9",
    });
    const found = await crm.searchCustomers({ query: "Amina", branchId });
    expect(found.customers).toHaveLength(1);
    expect(found.customers[0]?.delivery).toEqual({ address: "Piedmont Plaza", doorNumber: "9" });
  });

  it("saves a name with an address, and finds the same person again by both", async () => {
    await crm.saveDeliveryDetails({
      displayName: "Wanjiru",
      address: "Kipro Centre, Westlands",
      deliveryAmountMinor: 15_000,
    });
    await crm.saveDeliveryDetails({
      displayName: "wanjiru",
      address: "kipro centre westlands",
      phone: "0733 111 222",
      doorNumber: "7",
    });
    await crm.saveDeliveryDetails({ displayName: "Wanjiru", address: "Another place" });
    const found = await crm.searchCustomers({ query: "Wanjiru", branchId });
    expect(found.customers).toHaveLength(2);
    // The phone given later joins the same customer, and the blank amount keeps the saved one.
    const [first] = (await crm.searchCustomers({ query: "0733111222", branchId })).customers;
    expect(first?.delivery).toEqual({
      address: "kipro centre westlands",
      doorNumber: "7",
      deliveryAmountMinor: 15_000,
    });
  });

  it("keeps one customer when two tills save them at once, and a new one after they move", async () => {
    const save = () => crm.saveDeliveryDetails({ displayName: "Njeri", address: "Gate 5" });
    const saved = await Promise.all([save(), save(), save()]);
    const ids = new Set(saved.map((row) => (row.saved ? row.customerId : "unsaved")));
    expect(ids.size).toBe(1);
    const [customerId] = [...ids];
    await crm.saveDeliveryDetails({
      customerId: customerId!,
      displayName: "Njeri",
      address: "Gate 9",
    });
    const other = await save();
    expect(other).toMatchObject({ saved: true });
    expect(other).not.toMatchObject({ customerId });
  });

  it("drops the old door and amount when a customer moves", async () => {
    const phone = "0712345678";
    await crm.saveDeliveryDetails({
      displayName: "Amina",
      phone,
      address: "Old Road",
      doorNumber: "4B",
      deliveryAmountMinor: 10_000,
    });
    await crm.saveDeliveryDetails({ displayName: "Amina", phone, address: "New Road" });
    const found = await crm.searchCustomers({ query: "Amina", branchId });
    expect(found.customers.map((row) => row.delivery)).toEqual([{ address: "New Road" }]);
  });

  it("saves nothing for a name alone, and keeps the address when the phone is mistyped", async () => {
    expect(await crm.saveDeliveryDetails({ displayName: "Walk-in" })).toEqual({ saved: false });
    expect(await crm.saveDeliveryDetails({ displayName: "Walk-in", phone: "07" })).toEqual({
      saved: false,
    });
    expect((await crm.searchCustomers({ query: "Walk-in", branchId })).customers).toHaveLength(0);
    const saved = await crm.saveDeliveryDetails({
      displayName: "Otieno",
      phone: "07",
      address: "Gate 2",
    });
    expect(saved.saved).toBe(true);
  });

  it.each(["0712", "0712 34", "0712 345 678", "+254712", "345678"])(
    "finds a customer by part of their phone: %s",
    async (query) => {
      await crm.saveDeliveryDetails({ displayName: "Amina", phone: "0712345678" });
      const found = await crm.searchCustomers({ query, branchId });
      expect(found.customers.map((row) => row.displayName)).toEqual(["Amina"]);
    },
  );

  it("keeps delivery details from staff who may not see contact details", async () => {
    await crm.saveDeliveryDetails({ displayName: "Amina", phone: "0712345678", doorNumber: "4B" });
    const limited = new CrmService(
      db,
      actor(allPermissionCodes.filter((code) => code !== permissions.crmCustomerContactView)),
      phonePolicy,
    );
    const found = await limited.searchCustomers({ query: "Amina", branchId });
    expect(found.customers[0]?.delivery).toBeUndefined();
  });
  it("keeps a phone typed for a picked customer who had none, and records who saved it", async () => {
    const created = await crm.createCustomer({ displayName: "Baraka", createdSource: "POS" });
    await crm.saveDeliveryDetails({
      customerId: created.id,
      displayName: "Baraka",
      phone: "0722 000 111",
      doorNumber: "12",
    });
    const found = await crm.searchCustomers({ query: "0722000111", branchId });
    expect(found.customers.map((row) => row.id)).toEqual([created.id]);
    const audit = db.sqlite
      .prepare(
        "SELECT actor_id FROM audit_events WHERE tenant_id=? AND action='CUSTOMER_DELIVERY_DETAILS_SAVED' AND entity_id=?",
      )
      .all(tenantId, created.id) as { actor_id: string }[];
    expect(audit).toEqual([{ actor_id: "user-demo-emmanuel-obiambo" }]);
  });

  it("leaves a phone that already belongs to another customer where it is", async () => {
    await crm.saveDeliveryDetails({ displayName: "Amina", phone: "0712345678" });
    const other = await crm.createCustomer({ displayName: "Baraka", createdSource: "POS" });
    const saved = await crm.saveDeliveryDetails({
      customerId: other.id,
      displayName: "Baraka",
      phone: "0712345678",
      doorNumber: "12",
    });
    expect(saved.saved).toBe(true);
    const found = await crm.searchCustomers({ query: "0712345678", branchId });
    expect(found.customers.map((row) => row.displayName)).toEqual(["Amina"]);
  });
});
