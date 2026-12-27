import { Btn, Status } from "@/components/app/ui";
import { formatDateTime } from "@/lib/currency";
import { formatMinor } from "@/payments/money";
import type { CashDrawerSession } from "@/payments/types";

export type DrawerAction = "End Shift" | "Count and end" | undefined;

/** The day's cash drawers, plus any left open from an earlier day. */
export function CashDrawers({
  drawers,
  earlier,
  zone,
  nameOf,
  actionFor,
  disabled,
  onCount,
  appCash,
}: {
  drawers: CashDrawerSession[];
  earlier: CashDrawerSession[];
  zone: string;
  nameOf: (userId: string) => string;
  actionFor: (drawer: CashDrawerSession, earlier: boolean) => DrawerAction;
  disabled: boolean;
  onCount: (drawerId: string) => void;
  /** Formatted cash taken for app orders, when there is any. */
  appCash?: string;
}) {
  if (!drawers.length && !earlier.length)
    return <p className="p-4 text-sm text-muted-foreground">No cash drawer was opened.</p>;
  return (
    <div>
      <ul className="divide-y divide-border">
        {[...earlier, ...drawers].map((drawer) => {
          const isEarlier = earlier.includes(drawer);
          const action = actionFor(drawer, isEarlier);
          return (
            <li key={drawer.id} className="space-y-2 p-4 text-[13px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <span className="text-sm font-semibold">{nameOf(drawer.employeeId)}</span>{" "}
                  <Status>
                    {drawer.status === "OPEN"
                      ? isEarlier
                        ? "Open from an earlier day"
                        : "Open"
                      : drawer.status === "REVIEW_REQUIRED"
                        ? "Needs approval"
                        : "Counted"}
                  </Status>
                  <p className="text-muted-foreground">
                    Opened {formatDateTime(drawer.openedAt, undefined, undefined, zone)}
                  </p>
                </div>
                {action && (
                  <Btn disabled={disabled} onClick={() => onCount(drawer.id)}>
                    {action}
                  </Btn>
                )}
              </div>
              {Object.entries(drawer.currencyBalances).map(([code, balance]) => {
                const rows: Array<[string, number]> = [
                  ["Opening float", balance.openingFloatMinor],
                ];
                if (!drawer.expectedHidden) {
                  rows.push(
                    [
                      "Cash in, less cash out",
                      balance.expectedCashMinor - balance.openingFloatMinor,
                    ],
                    ["Should be in the drawer", balance.expectedCashMinor],
                  );
                  if (balance.countedCashMinor !== undefined)
                    rows.push(
                      ["Counted", balance.countedCashMinor],
                      ["Difference", balance.varianceMinor ?? 0],
                    );
                }
                return (
                  <dl key={code} className="space-y-1">
                    {rows.map(([label, value]) => (
                      <div key={label} className="flex justify-between gap-3">
                        <dt className="text-muted-foreground">{label}</dt>
                        <dd className="num font-medium">{formatMinor(value, code)}</dd>
                      </div>
                    ))}
                  </dl>
                );
              })}
            </li>
          );
        })}
      </ul>
      {appCash && <AppCashNote amount={appCash} />}
    </div>
  );
}

export function AppCashNote({ amount }: { amount: string }) {
  return (
    <p className="m-4 rounded-md bg-warning-soft px-3 py-2 text-[13px] text-warning">
      {amount} cash was also taken for delivery-app orders. The expected figure leaves it out, so
      the count can come out higher by that much.
    </p>
  );
}
