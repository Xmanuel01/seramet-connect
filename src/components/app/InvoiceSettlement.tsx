import { formatMoney } from "@/lib/currency";
import type { InvoiceSettlementPresentation } from "@/lib/invoice-settlement-display";

/** Shared by the desktop invoice table and mobile invoice cards. */
export function InvoiceSettlement({
  presentation,
}: {
  presentation: InvoiceSettlementPresentation;
}) {
  if (presentation.kind === "single") {
    return <span className="text-[12px] font-medium text-foreground">{presentation.label}</span>;
  }

  const { provider, currency, cashDue, providerDue, cashPercent } = presentation;
  return (
    <div className="w-full min-w-[168px] max-w-[250px] overflow-hidden rounded-md border border-border">
      <div className="grid grid-cols-2 divide-x divide-border">
        <div className="flex min-w-0 flex-col justify-between gap-0.5 bg-warning-soft px-2 py-1.5">
          <span className="block text-[10px] font-medium text-warning">Cash</span>
          <span className="num block break-words text-right text-[12px] font-semibold text-warning">
            {formatMoney(cashDue, currency)}
          </span>
        </div>
        <div className="flex min-w-0 flex-col justify-between gap-0.5 bg-success-soft px-2 py-1.5">
          <span className="block break-words text-[10px] font-medium text-success">{provider}</span>
          <span className="num block break-words text-right text-[12px] font-semibold text-success">
            {formatMoney(providerDue, currency)}
          </span>
        </div>
      </div>
      <div className="flex h-[3px] bg-success" aria-hidden="true">
        <div className="h-full shrink-0 bg-warning" style={{ width: `${cashPercent}%` }} />
      </div>
    </div>
  );
}
