import type { KitchenPrintObligation, TransactionOrder } from "@/lib/transaction-engine";
import type { OrderForPrint, PrintJob } from "@/lib/seramet-print-service";

type Outcome = "BRIDGE_ACCEPTED" | "UNCERTAIN";
type Mutate = (action: string, payload: Record<string, unknown>) => Promise<unknown>;
type SendKitchenTickets = (
  order: OrderForPrint,
  amendmentType: "NEW" | "ADDITION" | "VOID" | "REPRINT",
  onKitchenDelivery: (job: PrintJob, result: Outcome, detail?: string) => void,
  authorization: { obligationId: string; claimToken: string },
) => { jobs: PrintJob[]; skipped: string[] };

/** What the till plans a ticket from. The printed words come from Seramet's own copy. */
export function kitchenTicketOrder(
  obligation: KitchenPrintObligation,
  order: TransactionOrder | undefined,
  requestedBy: string,
  terminalId: string,
): OrderForPrint {
  return {
    orderId: obligation.orderId,
    branch: order?.branch ?? obligation.branch,
    terminalId,
    ...(order?.table ? { table: order.table } : {}),
    orderType: order?.channel ?? "DINE_IN",
    requestedBy,
    cashier: order?.cashier ?? requestedBy,
    waiter: order?.waiter ?? order?.cashier ?? requestedBy,
    createdAt: obligation.createdAt,
    lines: obligation.lines.map((line) => ({
      id: line.id,
      name: line.name,
      category: line.category,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      productionStation: (line.productionStation ??
        "NONE") as OrderForPrint["lines"][number]["productionStation"],
      ...(line.itemNote ? { itemNote: line.itemNote } : {}),
    })),
    subtotal: order?.subtotal ?? 0,
    tax: order?.tax ?? 0,
    total: order?.total ?? 0,
    ...(order?.customer ? { customer: order.customer } : {}),
    ...(order?.kitchenNote ? { kitchenNote: order.kitchenNote } : {}),
  };
}

/**
 * Claims one waiting kitchen ticket and sends it to its station's printer, then records what
 * the print app answered. The claim is the guard against printing twice: Seramet lets only
 * one till claim a waiting ticket, so a second till's claim is refused and it prints nothing.
 * Resolves once the ticket is queued; `settled` resolves when its outcome is recorded.
 */
export async function printKitchenObligation(input: {
  obligation: KitchenPrintObligation;
  order: TransactionOrder | undefined;
  mutate: Mutate;
  sendKitchenTickets: SendKitchenTickets;
  requestedBy: string;
  terminalId: string;
  automaticRecovery?: boolean;
}): Promise<{ queued: boolean; message?: string; settled: Promise<Outcome> }> {
  const { obligation, mutate } = input;
  const claimToken = crypto.randomUUID();
  await mutate("claimKitchenPrintObligation", {
    obligationId: obligation.id,
    claimToken,
    ...(input.automaticRecovery ? { automaticRecovery: true } : {}),
  });
  const outcomes = new Map<string, Outcome>();
  const reasons = new Set<string>();
  let expected = 0;
  let finish: (outcome: Outcome) => void = () => undefined;
  const settled = new Promise<Outcome>((resolve) => (finish = resolve));
  const settle = (outcome: Outcome, reason?: string) =>
    mutate("settleKitchenPrintObligation", {
      obligationId: obligation.id,
      claimToken,
      outcome,
      ...(outcome === "UNCERTAIN"
        ? { failureReason: reason || "One or more recovery delivery routes were unconfirmed" }
        : {}),
    }).then(
      () => finish(outcome),
      () => finish("UNCERTAIN"),
    );
  const record = (jobId: string, outcome: Outcome, detail?: string) => {
    outcomes.set(jobId, outcome);
    if (detail) reasons.add(detail);
    if (!expected || outcomes.size !== expected) return;
    const overall = [...outcomes.values()].every((value) => value === "BRIDGE_ACCEPTED")
      ? "BRIDGE_ACCEPTED"
      : "UNCERTAIN";
    void settle(overall, [...reasons].join("; "));
  };
  const result = input.sendKitchenTickets(
    kitchenTicketOrder(obligation, input.order, input.requestedBy, input.terminalId),
    obligation.reviewReason ? "REPRINT" : obligation.kind === "ORIGINAL" ? "NEW" : "ADDITION",
    (job, outcome, detail) => queueMicrotask(() => record(job.id, outcome, detail)),
    { obligationId: obligation.id, claimToken },
  );
  expected = result.jobs.length;
  if (!expected) {
    await settle("UNCERTAIN", "No recovery delivery route was queued");
    return { queued: false, message: result.skipped.join("; "), settled };
  }
  return { queued: true, settled };
}
