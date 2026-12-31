import { useEffect, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { customerCreatePayload, customerSearchPath } from "@/crm/customer-360-model";
import { identityFromSummary, type PosCustomerIdentity } from "@/crm/pos-customer-link";
import type { CustomerSummary } from "@/crm/types";
import { customerContactLine } from "@/crm/customer-contact-line";
import { useCrmApi } from "@/crm/use-crm";
import { useAppContext } from "@/lib/app-context";
import { permissions } from "@/platform/permissions";

type SearchResponse = {
  ok: boolean;
  customers: CustomerSummary[];
};
type CreateResponse = {
  ok: boolean;
  customer: { id: string; customerCode: string; displayName: string };
};

export function PosCustomerPicker({
  value,
  disabled,
  onSelect,
  compact = false,
}: {
  value: PosCustomerIdentity | null;
  disabled: boolean;
  onSelect: (value: PosCustomerIdentity | null) => void;
  compact?: boolean;
}) {
  const { activeTenantId, branchId, currency, hasPermission } = useAppContext();
  const { request, command } = useCrmApi();
  const canSearch = hasPermission(permissions.crmCustomerView);
  const canCreate = hasPermission(permissions.crmCustomerManage);
  // Not found? Add them here and link them to the order in one step.
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [newPin, setNewPin] = useState("");
  const [newLocation, setNewLocation] = useState("");
  const [newDeliveryAmount, setNewDeliveryAmount] = useState("");
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<CustomerSummary[]>([]);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [message, setMessage] = useState("");
  const [searchRevision, setSearchRevision] = useState(0);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const lookupRef = useRef<AbortController | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const scope = activeTenantId + ":" + branchId;
  const [resultScope, setResultScope] = useState(scope);
  const visibleResults = resultScope === scope ? results : [];

  useEffect(() => {
    if (disabled || !canSearch || !open || !submitted) return;
    const controller = new AbortController();
    lookupRef.current?.abort();
    lookupRef.current = controller;
    setStatus("loading");
    setMessage("");
    setResults([]);
    setResultScope(scope);
    void request<SearchResponse>(
      customerSearchPath({
        query: submitted,
        branchId,
        isAllBranches: false,
        limit: 10,
      }),
      { signal: controller.signal },
    )
      .then((response) => {
        if (controller.signal.aborted) return;
        setResults(response.customers);
        setStatus("ready");
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setStatus("error");
        setMessage(cause instanceof Error ? cause.message : "Customer lookup failed");
      });
    return () => controller.abort();
  }, [branchId, canSearch, disabled, open, request, scope, searchRevision, submitted]);

  const choose = (customer: {
    id: string;
    customerCode: string;
    displayName: string;
    phone?: string;
    delivery?: CustomerSummary["delivery"];
  }) => {
    onSelect(identityFromSummary(customer));
    setOpen(false);
    setQuery("");
    setResults([]);
    setSubmitted(null);
    setStatus("idle");
    setAdding(false);
  };

  const closeLookup = () => {
    if (saving) return;
    lookupRef.current?.abort();
    setOpen(false);
    setQuery("");
    setSubmitted(null);
    setResults([]);
    setStatus("idle");
    setMessage("");
    setAdding(false);
    triggerRef.current?.focus();
  };

  const startAdding = () => {
    const term = (submitted ?? query).trim();
    // A search for a number is most likely a phone; anything else, a name.
    const looksLikePhone = /^[+0-9\s-]{6,}$/.test(term);
    setNewName(looksLikePhone ? "" : term);
    setNewPhone(looksLikePhone ? term.replace(/[^+0-9]/g, "") : "");
    setNewPin("");
    setNewLocation("");
    setNewDeliveryAmount("");
    setMessage("");
    setAdding(true);
  };

  const addCustomer = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setMessage("");
    try {
      const payload = customerCreatePayload({
        displayName: newName,
        phone: newPhone,
        email: "",
        accountType: "INDIVIDUAL",
        companyName: "",
        branchId,
        isAllBranches: false,
        taxPin: newPin,
        location: newLocation,
        deliveryAmount: newDeliveryAmount,
        currency,
      });
      const result = await command<CreateResponse>("/api/seramet/crm/customers", payload);
      // What was typed here goes on this order too, not only on the next one.
      choose({
        ...result.customer,
        ...(payload.phone ? { phone: payload.phone } : {}),
        ...(payload.location || payload.deliveryAmountMinor !== undefined
          ? {
              delivery: {
                ...(payload.location ? { address: payload.location } : {}),
                ...(payload.deliveryAmountMinor !== undefined
                  ? { deliveryAmountMinor: payload.deliveryAmountMinor }
                  : {}),
              },
            }
          : {}),
      });
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "Couldn't add the customer. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const search = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const term = query.trim();
    if (!term) return;
    setSubmitted(term);
    setSearchRevision((value) => value + 1);
  };

  return (
    <div
      onKeyDown={(event) => {
        if (event.key === "Escape" && open && !saving) {
          event.stopPropagation();
          closeLookup();
        }
      }}
      className={
        compact
          ? "relative ml-auto text-[12px]"
          : "mb-3 rounded-lg border border-border bg-card p-3 text-[12px]"
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {!compact && (
          <div>
            <span className="font-semibold">Customer account</span>
            <p className="mt-0.5 text-muted-foreground">
              {value ? value.displayName + " · " + value.customerCode : "Unlinked walk-in"}
            </p>
          </div>
        )}
        {compact && value && (
          <span className="max-w-36 truncate font-semibold">{value.displayName}</span>
        )}
        <div className="flex gap-2">
          {value && (
            <button
              type="button"
              disabled={disabled || !canSearch}
              onClick={() => {
                onSelect(null);
                setOpen(false);
              }}
              className="rounded-md border border-border px-3 py-1.5 font-semibold disabled:opacity-50"
            >
              Unlink
            </button>
          )}
          <button
            type="button"
            disabled={disabled || !canSearch}
            ref={triggerRef}
            aria-expanded={open}
            onClick={() => (open ? closeLookup() : setOpen(true))}
            className="rounded-md border border-border px-3 py-1.5 font-semibold disabled:opacity-50"
          >
            {open ? "Close lookup" : "Find customer"}
          </button>
        </div>
      </div>
      {!compact && !canSearch && (
        <p className="mt-2 text-muted-foreground">
          Customer lookup requires crm.customer.view permission for this role.
        </p>
      )}
      {!compact && disabled && (
        <p className="mt-2 text-muted-foreground">
          Customer changes are unavailable while disconnected or after billing begins.
        </p>
      )}
      {canSearch && !disabled && open && (
        <div
          className={
            compact
              ? "absolute right-0 top-10 z-40 w-[min(22rem,85vw)] rounded-lg border border-border bg-card p-3 shadow-xl"
              : "mt-3 border-t border-border pt-3"
          }
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-semibold">Find customer</span>
            <button
              type="button"
              aria-label="Close customer lookup"
              disabled={saving}
              onClick={closeLookup}
              className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <form onSubmit={search} className="flex gap-2">
            <input
              type="search"
              aria-label="Find an existing customer"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              maxLength={160}
              placeholder="Name, code or phone"
              className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-2"
            />
            <button
              type="submit"
              disabled={!query.trim() || status === "loading"}
              className="rounded-md bg-primary px-3 font-semibold text-primary-foreground disabled:opacity-50"
            >
              Search
            </button>
          </form>
          {status === "loading" && <p className="mt-2">Searching...</p>}
          {status === "error" && (
            <p role="alert" className="mt-2 text-danger">
              {message}
            </p>
          )}
          {status === "ready" && visibleResults.length === 0 && !adding && (
            <p className="mt-2 text-muted-foreground">No customer found.</p>
          )}
          {visibleResults.length > 0 && (
            <ul className="mt-2 max-h-44 space-y-1 overflow-y-auto">
              {visibleResults.map((customer) => {
                const details = customerContactLine(customer, currency);
                return (
                  <li key={customer.id}>
                    <button
                      type="button"
                      className="w-full rounded-md border border-border px-3 py-2 text-left hover:bg-secondary"
                      onClick={() => choose(customer)}
                    >
                      <span className="font-semibold">{customer.displayName}</span>
                      <span className="ml-2 text-muted-foreground">{customer.customerCode}</span>
                      {details && (
                        <span className="block break-words text-muted-foreground">{details}</span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {canCreate && !adding && (
            <button
              type="button"
              onClick={startAdding}
              className="mt-2 font-semibold text-primary hover:underline"
            >
              {status === "ready" && visibleResults.length === 0
                ? "Add as new customer"
                : "+ New customer"}
            </button>
          )}
          {canCreate && adding && (
            <form onSubmit={addCustomer} className="mt-2 grid gap-2 border-t border-border pt-2">
              <input
                aria-label="New customer name"
                required
                maxLength={160}
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="Name"
                className="h-9 rounded-md border border-border bg-background px-2"
              />
              <input
                aria-label="New customer phone"
                inputMode="tel"
                maxLength={20}
                value={newPhone}
                onChange={(event) => setNewPhone(event.target.value.replace(/[^+0-9]/g, ""))}
                placeholder="Phone (optional)"
                className="h-9 rounded-md border border-border bg-background px-2"
              />
              <input
                aria-label="New customer KRA PIN"
                maxLength={20}
                value={newPin}
                onChange={(event) => setNewPin(event.target.value.toUpperCase())}
                placeholder="KRA PIN (optional)"
                className="h-9 rounded-md border border-border bg-background px-2 uppercase"
              />
              <input
                aria-label="New customer location"
                maxLength={200}
                value={newLocation}
                onChange={(event) => setNewLocation(event.target.value)}
                placeholder="Location (optional)"
                className="h-9 rounded-md border border-border bg-background px-2"
              />
              <input
                aria-label="New customer delivery amount"
                inputMode="decimal"
                maxLength={12}
                value={newDeliveryAmount}
                onChange={(event) => setNewDeliveryAmount(event.target.value)}
                placeholder={`Delivery amount in ${currency} (optional)`}
                className="h-9 rounded-md border border-border bg-background px-2"
              />
              {message && (
                <p role="alert" className="text-danger">
                  {message}
                </p>
              )}
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={saving || !newName.trim()}
                  className="rounded-md bg-primary px-3 py-1.5 font-semibold text-primary-foreground disabled:opacity-50"
                >
                  {saving ? "Adding…" : "Add and use"}
                </button>
                <button
                  type="button"
                  onClick={() => setAdding(false)}
                  className="rounded-md border border-border px-3 py-1.5 font-semibold"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
