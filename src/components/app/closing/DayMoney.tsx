import { TD, TH } from "@/components/app/ui";
import type { dayMoneyReceived } from "@/payments/day-close-checklist";
import { formatMinor } from "@/payments/money";

/** Money received by payment method: till bills beside money taken for delivery-app orders. */
export function DayMoney({
  money,
  currency,
  methodName,
}: {
  money: ReturnType<typeof dayMoneyReceived>;
  currency: string;
  methodName: (method: string) => string;
}) {
  const amount = (minor: number) => (minor ? formatMinor(minor, currency) : "—");
  if (!money.rows.length)
    return <p className="p-4 text-sm text-muted-foreground">No payments on this day.</p>;
  return (
    <div>
      {money.rows.length > 0 && (
        <div className="overflow-x-auto">
          <table aria-label="Money received" className="num w-full">
            <thead>
              <tr>
                <TH>Paid by</TH>
                <TH className="text-right">Till bills</TH>
                <TH className="text-right">App orders</TH>
                <TH className="text-right">Total</TH>
              </tr>
            </thead>
            <tbody>
              {money.rows.map((row) => (
                <tr key={row.method}>
                  <TD>{methodName(row.method)}</TD>
                  <TD className="text-right">{amount(row.billsMinor)}</TD>
                  <TD className="text-right">{amount(row.appOrdersMinor)}</TD>
                  <TD className="text-right font-semibold">
                    {amount(row.billsMinor + row.appOrdersMinor)}
                  </TD>
                </tr>
              ))}
              <tr className="font-semibold">
                <TD>Total</TD>
                <TD className="text-right">{amount(money.billsMinor)}</TD>
                <TD className="text-right">{amount(money.appOrdersMinor)}</TD>
                <TD className="text-right">{amount(money.billsMinor + money.appOrdersMinor)}</TD>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
