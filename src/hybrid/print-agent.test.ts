import { expect, it } from "vitest";
import { isPrintAgentCommand, printAgentActor, printAgentId } from "@/hybrid/print-agent";

it("lets a PC act for its own printer only, and only on kitchen tickets", () => {
  const actorId = printAgentId("pc-1");
  expect(isPrintAgentCommand("pc-1", { actorId, action: "claimKitchenPrintObligations" })).toBe(
    true,
  );
  expect(isPrintAgentCommand("pc-1", { actorId, action: "settleKitchenPrintObligation" })).toBe(
    true,
  );
  expect(isPrintAgentCommand("pc-2", { actorId, action: "claimKitchenPrintObligations" })).toBe(
    false,
  );
  for (const action of ["settleInvoice", "requestRefund", "recordReceiptReprint"])
    expect(isPrintAgentCommand("pc-1", { actorId, action })).toBe(false);
  expect(
    printAgentActor({
      tenantId: "t",
      branchId: "b",
      syncDeviceId: "pc-1",
      hardwareDeviceId: "h",
    }).permissions,
  ).toEqual(["orders.update"]);
});
