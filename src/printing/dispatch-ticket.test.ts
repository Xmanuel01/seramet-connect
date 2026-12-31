import { expect, it } from "vitest";
import {
  createEmptyTransactionState,
  TransactionEngine,
  type OrderDraft,
} from "@/lib/transaction-engine";
import { SerametPrintService, type OrderForPrint } from "@/lib/seramet-print-service";
import { getConfiguredBranchHardwareProfile } from "@/platform/adapters/print-profile-adapter";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import { printerConfigurationSchema } from "@/printing/printer-configuration";
import { byCategory } from "@/printing/category-stations";

/** Two printers: one for the kitchen, one at the counter for the bar and dispatch. */
function branch(options: { wholeOrder: boolean; dispatchPrinter: boolean; mode?: string }) {
  const state = createDefaultDemoPlatformState();
  const settings = state.branches.find((row) => row.id === DEMO_WESTLANDS_BRANCH_ID)!;
  settings.metadata = {
    ...settings.metadata,
    kitchenMode: options.mode ?? "PRINTER_ONLY",
    dispatchWholeOrder: options.wholeOrder,
  };
  const [front, kitchen] = state.devices.filter(
    (row) => row.branchId === DEMO_WESTLANDS_BRANCH_ID && row.deviceType === "PRINTER",
  );
  const printing = (name: string, stations: string[]) =>
    printerConfigurationSchema.parse({
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      name,
      bridgeId: crypto.randomUUID(),
      transport: "TCP",
      host: "127.0.0.1",
      roles: ["RECEIPT"],
      stations,
    });
  front!.printing = printing("Counter", options.dispatchPrinter ? ["BAR", "DISPATCH"] : ["BAR"]);
  kitchen!.printing = printing("Kitchen", ["MAIN-KITCHEN"]);
  setConfigurationRepositoryForTests(new ConfigurationRepository(state));
}

const draft: OrderDraft = {
  tenantId: DEMO_TENANT_ID,
  branchId: DEMO_WESTLANDS_BRANCH_ID,
  branch: "Westlands",
  channel: "Dine-In",
  cashier: "Cashier One",
  customer: "Table 1",
  lines: [
    { name: "Maharagwe", productionStation: "MAIN-KITCHEN" },
    { name: "Passion Juice", productionStation: "BAR" },
    { name: "Water 500ml", productionStation: "NONE" },
  ].map((line) => ({ ...line, id: line.name, category: "Any", quantity: 1, unitPrice: 200 })),
};

function tickets() {
  let state = TransactionEngine.holdOrder(createEmptyTransactionState(DEMO_TENANT_ID), draft);
  state = TransactionEngine.sendToKitchen(state, state.orders[0]!.id, "Cashier One");
  return Object.fromEntries(
    state.kitchenPrintObligations!.map((ticket) => [
      ticket.station,
      ticket.lines.map((line) => line.name),
    ]),
  );
}

const everything = ["Maharagwe", "Passion Juice", "Water 500ml"];

it("gives the kitchen only its dishes and dispatch the whole order", () => {
  branch({ wholeOrder: true, dispatchPrinter: true });
  expect(tickets()).toEqual({
    "MAIN-KITCHEN": ["Maharagwe"],
    BAR: ["Passion Juice"],
    DISPATCH: everything,
  });
});

it("adds no dispatch ticket when it is off, or when no printer would print it", () => {
  const stationsOnly = { "MAIN-KITCHEN": ["Maharagwe"], BAR: ["Passion Juice"] };
  branch({ wholeOrder: false, dispatchPrinter: true });
  expect(tickets()).toEqual(stationsOnly);
  branch({ wholeOrder: true, dispatchPrinter: false });
  expect(tickets()).toEqual(stationsOnly);
});

it("prints dispatch on its own printer, also where the kitchen works from screens", () => {
  branch({ wholeOrder: true, dispatchPrinter: true, mode: "KDS_ONLY" });
  const profile = getConfiguredBranchHardwareProfile(DEMO_WESTLANDS_BRANCH_ID, DEMO_TENANT_ID);
  const { jobs } = SerametPrintService.createProductionTicketJobs(
    profile,
    {
      orderId: "ORD-1",
      branch: "Westlands",
      channel: "Dine-In",
      cashier: "Cashier One",
      customer: "Table 1",
      lines: draft.lines.map((line) => ({ ...line, productionStation: "DISPATCH" })),
    } as unknown as OrderForPrint,
    [],
  );
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({
    documentType: "DISPATCH_TICKET",
    printerId: "device-demo-wst-front",
  });
  for (const name of everything) expect(jobs[0]!.content).toContain(name.toUpperCase());
});

it("shows one row per category and marks a category made in two places", () => {
  expect(
    byCategory([
      { category: "Mains", stationId: "kitchen", items: 12 },
      { category: "Snacks", stationId: "bar", items: 1 },
      { category: "Snacks", stationId: "kitchen", items: 3 },
      { category: "Water", stationId: null, items: 2 },
    ]).map(({ category, items, chosen }) => [category, items, chosen]),
  ).toEqual([
    ["Mains", 12, "kitchen"],
    ["Snacks", 4, "mixed"],
    ["Water", 2, "none"],
  ]);
});
