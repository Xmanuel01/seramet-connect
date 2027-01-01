import { useEffect, useState } from "react";
import { ChefHat } from "lucide-react";
import { Btn } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { kitchenScreenMarksReady } from "@/kitchen/kds-availability";
import { linesAwaitingReady, ordersDueReady, prepDueAt } from "@/kitchen/ready-without-screen";
import { useAppContext } from "@/lib/app-context";
import type { TransactionOrder } from "@/lib/transaction-engine";
import { permissions } from "@/platform/permissions";

/** How long "Not yet" waits before asking about the same order again. */
const askAgainMs = 5 * 60_000;

// Each page mounts its own prompt, so an order put off is remembered outside it.
const askAgainAt = new Map<string, number>();

/**
 * At a branch without a kitchen screen, nobody in the kitchen can mark an order ready. Once an
 * order's preparation time is up this asks the till, on the pages that show orders, whether it is
 * ready (KI-PRNUM-READY-WITHOUT-SCREEN). A branch with a kitchen screen never sees it.
 */
export function ReadyCheckPrompt({
  orders,
  mutate,
}: {
  orders: readonly TransactionOrder[];
  mutate: (action: string, payload: unknown) => Promise<unknown>;
}) {
  const { branchId, branchRecords, isAllBranches, hasPermission, timeZone } = useAppContext();
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const branch = branchRecords.find((item) => item.id === branchId);
  const applies =
    !isAllBranches &&
    !!branch &&
    !kitchenScreenMarksReady(branch.metadata) &&
    hasPermission(permissions.ordersServe);
  const due = applies
    ? ordersDueReady(orders, branchId, now).filter(
        (order) => (askAgainAt.get(order.id) ?? 0) <= now,
      )
    : [];
  const order = due[0];
  if (!order) return null;

  const dueAt = prepDueAt(order);
  const dueTime = new Date(dueAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  });
  const lateMinutes = Math.max(0, Math.floor((now - dueAt) / 60_000));
  const notYet = () => {
    askAgainAt.set(order.id, Date.now() + askAgainMs);
    setError("");
    setNow(Date.now());
  };
  const markReady = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await mutate("markOrderReady", { orderId: order.id });
      askAgainAt.delete(order.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't mark it ready. Try again.");
    } finally {
      setBusy(false);
      setNow(Date.now());
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && notYet()}>
      <DialogContent
        className="max-h-[90dvh] max-w-md overflow-y-auto"
        // It can open while someone is typing: no stray tap or Enter may answer or close it.
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ChefHat aria-hidden className="h-5 w-5 text-primary" />
            Is {order.id} ready?
          </DialogTitle>
          <DialogDescription>
            {order.customer?.trim() ? `${order.customer.trim()} · ` : ""}
            {lateMinutes < 1
              ? `Preparation time was up at ${dueTime}`
              : `Preparation time was up at ${dueTime}, ${lateMinutes} min ago`}
            {due.length > 1 ? ` · ${due.length - 1} more to check` : ""}
          </DialogDescription>
        </DialogHeader>
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {linesAwaitingReady(order).map((line) => (
            <li key={line.id} className="px-3 py-2">
              <span className="font-semibold">{line.quantity} ×</span> {line.name}
            </li>
          ))}
        </ul>
        <p className="text-sm text-muted-foreground">
          This branch has no kitchen screen, so the kitchen can't mark it ready. Sending it out with
          a rider also marks it ready.
        </p>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <div className="grid grid-cols-2 gap-2">
          <Btn variant="primary" className="h-11" disabled={busy} onClick={() => void markReady()}>
            Mark ready
          </Btn>
          <Btn className="h-11" disabled={busy} onClick={notYet}>
            Not yet
          </Btn>
        </div>
      </DialogContent>
    </Dialog>
  );
}
