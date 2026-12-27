import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { Btn } from "@/components/app/ui";
import { buttonClass } from "@/components/app/button-class";
import { plainStatus } from "@/lib/plain-status";
import type { CloseTask, CloseTaskKey } from "@/payments/day-close-checklist";
import { formatMinor } from "@/payments/money";

type FixLink =
  | { to: "/orders" | "/invoices" | "/refunds" | "/general-ledger" }
  | {
      to: "/payment-control";
      search: { tab: "payments" | "settlements" | "cash-drawers" | "bank" };
    };

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const copy: Record<
  CloseTaskKey,
  { title: (count: number) => string; help: string; fix?: { label: string; link: FixLink } }
> = {
  "app-orders": {
    title: (n) =>
      plural(n, "delivery-app order not handed over", "delivery-app orders not handed over"),
    help: "Tick the ones the rider has taken. The app still owes you the money.",
  },
  orders: {
    title: (n) => plural(n, "order still open", "orders still open"),
    help: "Serve and bill them, take payment, or cancel them with a reason.",
    fix: { label: "Open Orders", link: { to: "/orders" } },
  },
  invoices: {
    title: (n) => plural(n, "invoice not finished", "invoices not finished"),
    help: "Issue, settle or void them.",
    fix: { label: "Open Invoices", link: { to: "/invoices" } },
  },
  refunds: {
    title: (n) => plural(n, "refund not finished", "refunds not finished"),
    help: "Approve, reject or pay out each refund.",
    fix: { label: "Open Refunds", link: { to: "/refunds" } },
  },
  payments: {
    title: (n) => plural(n, "payment not confirmed", "payments not confirmed"),
    help: "Check whether the money arrived, then confirm or cancel.",
    fix: {
      label: "Open Payments",
      link: { to: "/payment-control", search: { tab: "payments" } },
    },
  },
  "earlier-drawers": {
    title: (n) =>
      plural(n, "drawer from an earlier day is open", "drawers from earlier days are open"),
    help: "Someone who can close the day must count and end it under Cash drawers.",
  },
  shifts: {
    title: (n) => plural(n, "cashier shift still open", "cashier shifts still open"),
    help: "Count and end each cashier's shift under Cash drawers.",
  },
  "drawer-review": {
    title: (n) => plural(n, "cash count needs approval", "cash counts need approval"),
    help: "Approve the cash difference first.",
    fix: {
      label: "Open Cash drawers",
      link: { to: "/payment-control", search: { tab: "cash-drawers" } },
    },
  },
  "drawer-dates": {
    title: (n) =>
      plural(n, "drawer holds cash from a later day", "drawers hold cash from a later day"),
    help: "This day can't close while the drawer includes a later day's cash.",
    fix: {
      label: "Open Cash drawers",
      link: { to: "/payment-control", search: { tab: "cash-drawers" } },
    },
  },
  payouts: {
    title: (n) => plural(n, "pay-out waiting for approval", "pay-outs waiting for approval"),
    help: "Approve or reject the cash request before the drawer is counted.",
    fix: {
      label: "Open Cash drawers",
      link: { to: "/payment-control", search: { tab: "cash-drawers" } },
    },
  },
  exceptions: {
    title: (n) => plural(n, "payment problem", "payment problems"),
    help: "Resolve it in the reconciliation list.",
    fix: {
      label: "Open Reconciliation",
      link: { to: "/payment-control", search: { tab: "bank" } },
    },
  },
  journals: {
    title: (n) => plural(n, "accounting entry not finished", "accounting entries not finished"),
    help: "Post or correct the entry in the ledger.",
    fix: { label: "Open Ledger", link: { to: "/general-ledger" } },
  },
  settlements: {
    title: (n) => plural(n, "app payout not posted", "app payouts not posted"),
    help: "Match and post the payout.",
    fix: {
      label: "Open Settlements",
      link: { to: "/payment-control", search: { tab: "settlements" } },
    },
  },
};

/** Everything that stops the day closing, each with the place or button that fixes it. */
export function DayCloseTasks({
  tasks,
  currency,
  canHandOver,
  busy,
  onHandOver,
}: {
  tasks: CloseTask[];
  currency: string;
  canHandOver: boolean;
  busy: boolean;
  onHandOver: (orderIds: string[]) => void;
}) {
  const [picked, setPicked] = useState<string[]>([]);
  if (!tasks.length)
    return (
      <p className="flex items-center gap-2 p-4 text-sm">
        <CheckCircle2 aria-hidden="true" className="h-5 w-5 shrink-0 text-success" />
        Nothing is stopping this day from closing.
      </p>
    );
  return (
    <ul className="divide-y divide-border">
      {tasks.map((task) => {
        const { title, help, fix } = copy[task.key];
        const pickable = task.key === "app-orders" && canHandOver;
        const chosen = task.items.filter((item) => picked.includes(item.id)).map(({ id }) => id);
        const all = chosen.length === task.items.length;
        return (
          <li key={task.key} className="space-y-3 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 gap-3">
                <AlertTriangle
                  aria-hidden="true"
                  className="mt-0.5 h-4 w-4 shrink-0 text-warning"
                />
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold">{title(task.items.length)}</h3>
                  <p className="text-[13px] text-muted-foreground">{help}</p>
                </div>
              </div>
              {pickable ? (
                <Btn
                  variant="primary"
                  disabled={busy || !chosen.length}
                  onClick={() => onHandOver(chosen)}
                >
                  {busy
                    ? "Saving..."
                    : `Mark handed over${chosen.length ? ` (${chosen.length})` : ""}`}
                </Btn>
              ) : (
                fix && (
                  <Link {...fix.link} className={buttonClass()}>
                    {fix.label}
                  </Link>
                )
              )}
            </div>
            {pickable && (
              <label className="ml-7 flex w-fit items-center gap-2 text-[13px]">
                <input
                  type="checkbox"
                  checked={all}
                  disabled={busy}
                  onChange={() => setPicked(all ? [] : task.items.map(({ id }) => id))}
                />
                Select all
              </label>
            )}
            <ul className="ml-7 grid max-h-64 gap-x-6 overflow-y-auto text-[13px] sm:grid-cols-2">
              {task.items.map((item) => {
                const row = (
                  <>
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-medium">{item.id}</span>
                      {item.detail && item.detail !== item.id && (
                        <span className="text-muted-foreground"> · {item.detail}</span>
                      )}
                      {item.status && !pickable && (
                        <span className="text-muted-foreground"> · {plainStatus(item.status)}</span>
                      )}
                    </span>
                    {item.amountMinor !== undefined && (
                      <span className="num shrink-0">
                        {formatMinor(item.amountMinor, currency)}
                      </span>
                    )}
                  </>
                );
                return (
                  <li key={item.id} className="min-w-0 border-b border-border/60 py-1.5">
                    {pickable ? (
                      <label className="flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={picked.includes(item.id)}
                          disabled={busy}
                          onChange={(event) =>
                            setPicked((ids) =>
                              event.target.checked
                                ? [...ids, item.id]
                                : ids.filter((id) => id !== item.id),
                            )
                          }
                        />
                        {row}
                      </label>
                    ) : (
                      <div className="flex items-center gap-2">{row}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          </li>
        );
      })}
    </ul>
  );
}
