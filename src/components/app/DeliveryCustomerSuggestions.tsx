import { useEffect, useState } from "react";
import { customerSearchPath } from "@/crm/customer-360-model";
import { identityFromSummary, type PosCustomerIdentity } from "@/crm/pos-customer-link";
import type { CustomerSummary } from "@/crm/types";
import { useCrmApi } from "@/crm/use-crm";
import { formatMoney } from "@/lib/currency";
import { majorFromMinor } from "@/payments/money";

/** Saved customers matching what is being typed into the delivery form; one tap fills it in. */
export function DeliveryCustomerSuggestions({
  term,
  branchId,
  currency,
  onPick,
}: {
  term: string;
  branchId: string;
  currency: string;
  onPick: (customer: PosCustomerIdentity) => void;
}) {
  const { request } = useCrmApi();
  const query = term.trim();
  const [found, setFound] = useState<{ query: string; customers: CustomerSummary[] } | null>(null);

  useEffect(() => {
    if (query.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void request<{ customers: CustomerSummary[] }>(
        customerSearchPath({ query, branchId, isAllBranches: false, limit: 6 }),
        { signal: controller.signal },
      )
        .then(({ customers }) => {
          if (!controller.signal.aborted) setFound({ query, customers });
        })
        // Typing the details by hand still works, so a failed lookup shows nothing.
        .catch(() => undefined);
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [branchId, query, request]);

  if (query.length < 2 || found?.query !== query || !found.customers.length) return null;
  return (
    <ul
      aria-label="Saved customers"
      className="absolute inset-x-0 top-full z-30 mt-1 max-h-64 overflow-y-auto rounded-lg border border-border bg-card p-1 shadow-xl"
    >
      {found.customers.map((customer) => {
        const amount = customer.delivery?.deliveryAmountMinor;
        const details = [
          customer.phone,
          customer.delivery?.address,
          customer.delivery?.doorNumber,
          amount === undefined
            ? undefined
            : `Delivery ${formatMoney(majorFromMinor(amount, currency), currency)}`,
        ].filter(Boolean);
        return (
          <li key={customer.id}>
            <button
              type="button"
              // Keeps the field focused, so its blur doesn't close the list before the tap lands.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(identityFromSummary(customer))}
              className="min-h-11 w-full rounded-md px-3 py-2 text-left text-xs hover:bg-secondary focus:bg-secondary"
            >
              <span className="block font-semibold">{customer.displayName}</span>
              <span className="block break-words text-muted-foreground">
                {details.join(" · ") || customer.customerCode}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
