import {
  bridgeConfigReady,
  loadInstalledPrintBridgeConfig,
} from "@/lib/print-bridge-client-config";
import { SerametLocalPrintBridge, SerametPrintService } from "@/lib/seramet-print-service";

/** An accepted app order whose receipt is due, and the printer and print bridge it is for. */
export type AppReceiptToPrint = { orderId: string; printerId: string; bridgeId: string };

type Scope = { tenantId: string; branchId: string };

const RETRY_MS = 60_000;
// Each page mounts its own shell, so what was just tried is remembered outside it.
const triedAt = new Map<string, number>();

/**
 * Prints the receipts that are due on this computer's own printer. A till without that printer
 * leaves them to the one that has it, and a receipt already taken is refused by the server.
 */
export async function printDueAppReceipts(due: AppReceiptToPrint[], scope: Scope) {
  const config = loadInstalledPrintBridgeConfig();
  const waiting = due.filter(({ orderId }) => Date.now() - (triedAt.get(orderId) ?? 0) >= RETRY_MS);
  if (!waiting.length || !bridgeConfigReady(config)) return;
  for (const { orderId } of waiting) triedAt.set(orderId, Date.now());
  const bridgeId = await installedBridgeId(config.endpoint);
  for (const receipt of waiting) {
    if (receipt.bridgeId !== bridgeId) continue;
    // Tried again while it is still listed; the order has a button to print it by hand.
    await SerametLocalPrintBridge.submitToInstalledBridge(
      { ...scope, ...receipt, documentType: "APP_ORDER" },
      config.token,
      config.endpoint,
    ).catch(() => undefined);
  }
}

/** Prints an app order's receipt again, or for the first time where it couldn't print itself. */
export async function printAppReceipt(orderId: string, scope: Scope) {
  const config = loadInstalledPrintBridgeConfig();
  if (!bridgeConfigReady(config))
    return { accepted: false, message: "This device has no receipt printer. Print from the till." };
  try {
    const profile = SerametPrintService.getBranchHardwareProfile(scope.branchId, scope.tenantId);
    const printer = SerametPrintService.resolvePrinter(profile, "RECEIPT").printer;
    if (!printer) return { accepted: false, message: "No printer is set up for receipts." };
    return await SerametLocalPrintBridge.submitToInstalledBridge(
      {
        ...scope,
        orderId,
        printerId: printer.id,
        documentType: "APP_ORDER",
        reprintReason: "Printed by hand from the app order",
        authorizationReprintId: crypto.randomUUID(),
      },
      config.token,
      config.endpoint,
    );
  } catch (error) {
    return {
      accepted: false,
      message: error instanceof Error ? error.message : "The receipt didn't print. Try again.",
    };
  }
}

async function installedBridgeId(endpoint: string) {
  try {
    const response = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(2_000) });
    return ((await response.json()) as { bridgeId?: string }).bridgeId;
  } catch {
    return undefined;
  }
}
