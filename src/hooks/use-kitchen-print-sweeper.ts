import { useEffect, useRef } from "react";
import {
  ABANDONED_KOT_MS,
  KOT_RELEASE_WINDOW_MS,
  MAX_AUTOMATIC_KOT_RETRIES,
  type KitchenPrintObligation,
  type TransactionOrder,
} from "@/lib/transaction-engine";
import { kitchenPrintAutoEligible, kitchenPrintRecoveryItems } from "@/lib/kitchen-print-recovery";
import { printKitchenObligation } from "@/lib/kitchen-print-dispatch";

/** A ticket nobody has claimed this long was dropped; the till that took the order claims at once. */
export const UNCLAIMED_KOT_AFTER_MS = 20_000;
const SWEEP_EVERY_MS = 15_000;
/** A retry Seramet refused (not proven unsent) is asked again no sooner than this. */
const REFUSED_RETRY_PAUSE_MS = 5 * 60_000;

type Sweep = {
  obligations: readonly KitchenPrintObligation[];
  orders: readonly TransactionOrder[];
  branchId: string;
  today: string;
  /** The business date a time falls on at this branch. */
  businessDateOf: (iso: string) => string;
  now: number;
  refusedAt: ReadonlyMap<string, number>;
};

/**
 * What a till should do about the branch's kitchen tickets on one sweep (pure, for tests):
 * print tickets that were never claimed, such as accepted QR orders or an order whose till
 * closed before printing; and ask Seramet to put back to print uncertain tickets it may be
 * able to prove no printer was ever sent.
 */
export function kitchenSweepPlan(input: Sweep) {
  // Only today's tickets: yesterday's order may be long gone, and its order record may not be
  // on this till to say so, so an old ticket is a manager's call on Printers.
  const open = kitchenPrintRecoveryItems(input.obligations, input.branchId, {
    orders: input.orders,
    today: input.today,
  }).filter(
    (item) =>
      input.businessDateOf(item.createdAt) === input.today &&
      kitchenPrintAutoEligible(
        item,
        input.orders.find((order) => order.id === item.orderId),
      ),
  );
  const print = open.filter(
    (item) =>
      item.status === "PENDING" && input.now - Date.parse(item.updatedAt) >= UNCLAIMED_KOT_AFTER_MS,
  );
  const retry = open.filter(
    (item) =>
      (item.status === "UNCERTAIN" ||
        (item.status === "CLAIMED" &&
          input.now - Date.parse(item.updatedAt) >= ABANDONED_KOT_MS)) &&
      !item.claimToken?.startsWith("local:") &&
      (item.automaticRetries ?? 0) < MAX_AUTOMATIC_KOT_RETRIES &&
      input.now - Date.parse(item.updatedAt) >= KOT_RELEASE_WINDOW_MS &&
      input.now - (input.refusedAt.get(item.id) ?? 0) >= REFUSED_RETRY_PAUSE_MS,
  );
  return { print: print.slice(0, 3), retry: retry.slice(0, 3) };
}

/**
 * Keeps a till printing the branch's kitchen tickets that no screen is printing: in cloud
 * mode a ticket prints only from a browser, so one that no till claimed stayed unprinted.
 * Every till with the print app may run this; Seramet's claim lets only one print a ticket.
 * Off while the branch PC holds the branch, because it prints its own tickets.
 */
export function useKitchenPrintSweeper(input: {
  enabled: boolean;
  branchId: string;
  today: string;
  businessDateOf: (iso: string) => string;
  obligations: readonly KitchenPrintObligation[];
  orders: readonly TransactionOrder[];
  mutate: (action: string, payload: Record<string, unknown>) => Promise<unknown>;
  sendKitchenTickets: Parameters<typeof printKitchenObligation>[0]["sendKitchenTickets"];
  requestedBy: string;
}) {
  const latest = useRef(input);
  latest.current = input;
  const refusedAt = useRef(new Map<string, number>());
  const busy = useRef(false);

  useEffect(() => {
    if (!input.enabled) return;
    const sweep = async () => {
      const current = latest.current;
      if (busy.current || !current.enabled) return;
      busy.current = true;
      try {
        const plan = kitchenSweepPlan({
          obligations: current.obligations,
          orders: current.orders,
          branchId: current.branchId,
          today: current.today,
          businessDateOf: current.businessDateOf,
          now: Date.now(),
          refusedAt: refusedAt.current,
        });
        for (const obligation of plan.retry) {
          try {
            await current.mutate("releaseUnsentKitchenPrint", { obligationId: obligation.id });
          } catch {
            // Not proven unsent, or already handled: it stays for a manager on Printers.
            refusedAt.current.set(obligation.id, Date.now());
          }
        }
        for (const obligation of plan.print) {
          try {
            await printKitchenObligation({
              obligation,
              order: current.orders.find((order) => order.id === obligation.orderId),
              mutate: current.mutate,
              sendKitchenTickets: current.sendKitchenTickets,
              requestedBy: current.requestedBy,
              terminalId: "AUTO-KOT-RECOVERY",
              automaticRecovery: true,
            });
          } catch {
            // Another till claimed it first, or the ticket changed: nothing was sent from here.
          }
        }
      } finally {
        busy.current = false;
      }
    };
    const timer = window.setInterval(() => void sweep(), SWEEP_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [input.enabled]);
}
