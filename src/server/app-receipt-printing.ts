import { appReceiptJobId, appReceiptOf } from "@/integrations/marketplace/app-receipt";
import type { AppReceiptToPrint } from "@/lib/app-receipt-printing";
import type { TransactionState } from "@/lib/transaction-engine";
import type { ConfigurationRepository } from "@/platform/repositories/configuration-repository";
import type { D1Database } from "@/server/database/d1";
import { printReservationId } from "@/server/printing-api";

/** A receipt that couldn't print by then is left to staff, who can print it from the order. */
const PRINT_WITHIN_MS = 60 * 60_000;
const MOST_AT_ONCE = 20;
/** Databases limit the values in one query; newest orders come first. */
const MAX_LOOKUPS = 90;

/**
 * App orders accepted lately whose own receipt no printer has taken yet, for the till whose
 * printer prints receipts. The print reservation is what stops two tills printing the same one.
 */
export async function appReceiptsToPrint(
  db: D1Database | undefined,
  configuration: ConfigurationRepository,
  state: TransactionState,
  tenantId: string,
  branchId: string,
  now = Date.now(),
): Promise<AppReceiptToPrint[]> {
  const printer = configuration
    .listDevices(tenantId, branchId)
    .find((device) => device.printing?.enabled && device.printing.roles.includes("RECEIPT"));
  if (!db || !printer?.printing) return [];
  const orders = state.orders
    .filter((order) => {
      const accepted = Date.parse(
        String(order.externalSource?.metadata["acceptanceConfirmedAt"] ?? ""),
      );
      return (
        order.branchId === branchId &&
        order.status !== "CANCELLED" &&
        Boolean(appReceiptOf(order)) &&
        now - accepted < PRINT_WITHIN_MS
      );
    })
    .slice(0, MAX_LOOKUPS);
  if (!orders.length) return [];
  const reservations = await Promise.all(
    orders.map((order) => printReservationId(tenantId, branchId, appReceiptJobId(order.id))),
  );
  const taken = new Set(
    (
      (
        await db
          .prepare(
            `SELECT id FROM audit_events WHERE tenant_id=? AND branch_id=?
               AND id IN (${reservations.map(() => "?").join(",")})`,
          )
          .bind(tenantId, branchId, ...reservations)
          .all<{ id: string }>()
      ).results ?? []
    ).map((row) => row.id),
  );
  return orders
    .filter((_, index) => !taken.has(reservations[index]!))
    .slice(0, MOST_AT_ONCE)
    .map((order) => ({
      orderId: order.id,
      printerId: printer.id,
      bridgeId: printer.printing!.bridgeId,
    }));
}
