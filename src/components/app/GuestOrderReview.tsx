import { useEffect, useRef, useState } from "react";
import { BellRing, Plus, RefreshCw, X } from "lucide-react";
import { useAppContext } from "@/lib/app-context";
import { permissions } from "@/platform/permissions";
import { useCrmApi, useCrmQuery } from "@/crm/use-crm";
import { Btn } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { GuestCartInput, PublicMenuItem } from "@/guest/types";
import type { TransactionOrder } from "@/lib/transaction-engine";
import { formatMinor } from "@/payments/money";

type ReviewOrder = {
  id: string;
  reference: string;
  table?: string;
  customer: string;
  serviceMode: string;
};
type Details = {
  order: TransactionOrder;
  orderHash: string;
  items: GuestCartInput["items"];
  menu: PublicMenuItem[];
  currency: string;
};
type Preview = {
  priceHash: string;
  subtotalMinor: number;
  taxMinor: number;
  serviceChargeMinor: number;
  totalMinor: number;
  currency: string;
};

export function GuestOrderReview() {
  const { activeTenantId, branchId, currentUser, salesTerminal, isAllBranches, hasPermission } =
    useAppContext();
  return salesTerminal && !isAllBranches && hasPermission(permissions.guestOrderAccept) ? (
    <ReviewQueue key={`${activeTenantId}:${branchId}:${currentUser.id}`} />
  ) : null;
}

function ReviewQueue() {
  const { branchId } = useAppContext();
  const { request } = useCrmApi();
  const [orders, setOrders] = useState<ReviewOrder[]>([]);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // No answer at all: guest orders can't arrive or be reviewed without internet, and this card
  // sits over the till's Place Order and Bill buttons, so it stays away until Seramet answers.
  const [unreachable, setUnreachable] = useState(false);
  const refreshRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    let stopped = false;
    let running = false;
    let failures = 0;
    let nextAllowed = 0;
    let timer: number | undefined;
    let controller: AbortController | undefined;

    const schedule = (delay: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void load(), delay);
    };
    const load = async (manual = false) => {
      if (stopped || running) return;
      if (document.hidden || !navigator.onLine) {
        schedule(30_000);
        return;
      }
      if (!manual && Date.now() < nextAllowed) {
        schedule(nextAllowed - Date.now());
        return;
      }
      running = true;
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller?.abort(), 12_000);
      try {
        const result = await request<{ orders: ReviewOrder[] }>(
          `/api/seramet/guest-admin/order-review?branchId=${encodeURIComponent(branchId)}`,
          { signal: controller.signal },
        );
        if (stopped) return;
        setOrders(result.orders);
        setError("");
        setUnreachable(false);
        failures = 0;
        nextAllowed = Date.now() + 5_000;
      } catch (cause) {
        if (stopped) return;
        failures++;
        setUnreachable(
          cause instanceof TypeError || (cause instanceof Error && cause.name === "AbortError"),
        );
        setError(cause instanceof Error ? cause.message : "Guest order alerts unavailable");
        nextAllowed = Date.now() + Math.min(120_000, 15_000 * 2 ** Math.min(failures, 3));
      } finally {
        window.clearTimeout(timeout);
        running = false;
        if (!stopped) schedule(Math.max(30_000, nextAllowed - Date.now()));
      }
    };
    const refresh = () => void load();
    refreshRef.current = () => void load(true);
    void load();
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    window.addEventListener("seramet:realtime", refresh);
    window.addEventListener("seramet:refresh", refresh);
    return () => {
      stopped = true;
      controller?.abort();
      window.clearTimeout(timer);
      refreshRef.current = null;
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      window.removeEventListener("seramet:realtime", refresh);
      window.removeEventListener("seramet:refresh", refresh);
    };
  }, [branchId, request]);
  const load = () => refreshRef.current?.();
  const current = selected ?? orders.find((order) => !dismissed.includes(order.id))?.id ?? null;
  const close = () => {
    if (current) setDismissed((items) => [...items, current]);
    setSelected(null);
  };
  return (
    <>
      {!unreachable && (orders.length > 0 || error || notice) && (
        <div
          className="fixed bottom-4 right-4 z-40 max-w-[min(92vw,380px)] rounded-xl border border-border bg-card p-3 shadow-xl"
          role="status"
        >
          <div className="flex items-center gap-2 text-sm font-bold">
            <BellRing className="h-4 w-4" />
            {error && !orders.length
              ? "Guest order review unavailable"
              : `Guest orders · ${orders.length} awaiting review`}
          </div>
          {error && <p className="mt-1 text-xs text-danger">{error}</p>}
          {notice && <p className="mt-1 text-xs">{notice}</p>}
          <div className="mt-2 flex gap-2">
            <Btn
              disabled={!orders.length}
              onClick={() => {
                setSelected(orders[0]!.id);
                setDismissed([]);
              }}
            >
              Review orders
            </Btn>
            <Btn onClick={() => void load()}>
              <RefreshCw className="h-3 w-3" />
              Refresh
            </Btn>
          </div>
        </div>
      )}
      {current && (
        <ReviewDialog
          key={current}
          orderId={current}
          onClose={close}
          onReviewed={async (message) => {
            close();
            setNotice(message);
            load();
            window.dispatchEvent(new Event("seramet:refresh"));
          }}
        />
      )}
    </>
  );
}

function ReviewDialog({
  orderId,
  onClose,
  onReviewed,
}: {
  orderId: string;
  onClose: () => void;
  onReviewed: (message: string) => Promise<void>;
}) {
  const { branchId } = useAppContext();
  const query = useCrmQuery<Details>(
    `/api/seramet/guest-admin/order-review/${encodeURIComponent(orderId)}?branchId=${encodeURIComponent(branchId)}`,
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            Guest order · {query.data?.order.table ? `Table ${query.data.order.table}` : orderId}
          </DialogTitle>
          <DialogDescription>
            {query.data?.order.guestContext?.serviceMode === "QR_TABLE"
              ? "Dine in"
              : query.data?.order.guestContext?.serviceMode === "DIRECT_DELIVERY"
                ? "Delivery"
                : "Takeaway"}{" "}
            · Review items before sending to the kitchen.
          </DialogDescription>
        </DialogHeader>
        {query.error && (
          <div role="alert">
            <p>{query.error}</p>
            <Btn onClick={() => void query.refresh()}>Refresh review</Btn>
          </div>
        )}
        {!query.data && !query.error && <p>Loading order…</p>}
        {query.data && (
          <ReviewEditor details={query.data} onClose={onClose} onReviewed={onReviewed} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ReviewEditor({
  details,
  onClose,
  onReviewed,
}: {
  details: Details;
  onClose: () => void;
  onReviewed: (message: string) => Promise<void>;
}) {
  const { branchId } = useAppContext();
  const { command } = useCrmApi();
  const [items, setItems] = useState(details.items);
  const [reason, setReason] = useState("");
  const [search, setSearch] = useState("");
  const [preview, setPreview] = useState<{ key: string; value: Preview } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const operation = useRef<{ body: string; key: string } | null>(null);
  const cartKey = JSON.stringify(items);
  const changed = cartKey !== JSON.stringify(details.items);
  const currentPreview = preview?.key === cartKey ? preview.value : null;
  const action = async (decision: "PREVIEW" | "ACCEPT" | "REJECT") => {
    if (busy) return;
    setBusy(true);
    setError("");
    const body = {
      branchId,
      orderId: details.order.id,
      orderHash: details.orderHash,
      decision,
      ...(decision !== "REJECT" ? { items } : {}),
      ...(decision === "ACCEPT" ? { priceHash: currentPreview?.priceHash } : {}),
      reason: reason.trim() || "Accepted at till",
    };
    const serialized = JSON.stringify(body);
    if (operation.current?.body !== serialized)
      operation.current = { body: serialized, key: crypto.randomUUID() };
    try {
      const result = await command<Preview & { status: string; duplicate?: boolean }>(
        "/api/seramet/guest-admin/order-review",
        { ...body, idempotencyKey: operation.current.key },
      );
      if (decision === "PREVIEW") setPreview({ key: cartKey, value: result });
      else
        await onReviewed(
          decision === "ACCEPT"
            ? `${details.order.id} accepted and sent to the kitchen.`
            : `${details.order.id} rejected. The kitchen received no items.`,
        );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Review could not be saved";
      setError(message);
      if (/Menu prices or availability changed|Guarded menu/.test(message)) setPreview(null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {details.order.customer} · {details.order.guestContext?.trackingReference} ·{" "}
        {details.order.lines.length} requested items
      </p>
      <fieldset disabled={busy} className="space-y-3">
        <div className="flex flex-wrap justify-between gap-2">
          <strong className="text-sm">Items to accept</strong>
          <Btn
            variant="danger"
            onClick={() => {
              setItems([]);
              setPreview(null);
            }}
          >
            Replace entire order
          </Btn>
        </div>
        <p className="text-xs text-muted-foreground">
          Keep or edit each item below. Only the items here will be sent when you accept.
        </p>
        {items.map((entry) => {
          const menuItem = details.menu.find((item) => item.id === entry.itemId);
          return (
            <div key={entry.itemId} className="rounded-lg border border-border p-3">
              <div className="flex items-center gap-3">
                <strong className="min-w-0 flex-1 text-sm">{menuItem?.name ?? entry.itemId}</strong>
                <input
                  aria-label={`Quantity for ${menuItem?.name ?? entry.itemId}`}
                  type="number"
                  min={1}
                  max={50}
                  value={entry.quantity}
                  onChange={(event) =>
                    setItems((current) =>
                      current.map((item) =>
                        item.itemId === entry.itemId
                          ? { ...item, quantity: Number(event.target.value) }
                          : item,
                      ),
                    )
                  }
                  className="h-9 w-20 rounded-md border border-border bg-card px-2"
                />
                <Btn
                  onClick={() =>
                    setItems((current) => current.filter((item) => item.itemId !== entry.itemId))
                  }
                >
                  <X className="h-3 w-3" />
                  Reject item
                </Btn>
              </div>
              {menuItem?.modifierGroups.map((group) => (
                <fieldset key={group.id} className="mt-2">
                  <legend className="text-xs font-semibold">
                    {group.name} ({group.minimum}–{group.maximum})
                  </legend>
                  <div className="flex flex-wrap gap-3">
                    {group.options.map((option) => (
                      <label key={option.id} className="flex items-center gap-1 text-xs">
                        <input
                          type="checkbox"
                          disabled={!option.available}
                          checked={entry.modifierIds?.includes(option.id) ?? false}
                          onChange={(event) =>
                            setItems((current) =>
                              current.map((item) =>
                                item.itemId === entry.itemId
                                  ? {
                                      ...item,
                                      modifierIds: event.target.checked
                                        ? [...(item.modifierIds ?? []), option.id]
                                        : item.modifierIds?.filter((id) => id !== option.id),
                                    }
                                  : item,
                              ),
                            )
                          }
                        />
                        {option.name}{" "}
                        {option.priceMinor ? formatMinor(option.priceMinor, details.currency) : ""}
                      </label>
                    ))}
                  </div>
                </fieldset>
              ))}
              <input
                aria-label={`Notes for ${menuItem?.name ?? entry.itemId}`}
                placeholder="Item notes"
                maxLength={280}
                value={entry.specialRequest ?? ""}
                onChange={(event) =>
                  setItems((current) =>
                    current.map((item) =>
                      item.itemId === entry.itemId
                        ? { ...item, specialRequest: event.target.value }
                        : item,
                    ),
                  )
                }
                className="mt-2 h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
              />
            </div>
          );
        })}
        {!items.length && (
          <p className="text-sm">Add replacement items below, or reject the whole order.</p>
        )}
        <details
          className="rounded-lg border border-border p-3"
          open={items.length === 0 ? true : undefined}
        >
          <summary className="cursor-pointer text-sm font-semibold">
            Add or replace menu items
          </summary>
          <input
            aria-label="Search replacement menu"
            placeholder="Search menu"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="my-3 h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
          />
          <div className="grid max-h-48 gap-2 overflow-y-auto sm:grid-cols-2">
            {details.menu
              .filter((item) => item.name.toLowerCase().includes(search.toLowerCase()))
              .map((item) => (
                <button
                  key={item.id}
                  disabled={!item.available || items.some((entry) => entry.itemId === item.id)}
                  onClick={() =>
                    setItems((current) => [...current, { itemId: item.id, quantity: 1 }])
                  }
                  className="flex items-center justify-between gap-2 rounded-md border border-border p-2 text-left text-xs disabled:opacity-40"
                >
                  <span>
                    {item.name} · {formatMinor(item.priceMinor, details.currency)}
                    {!item.available ? " · Sold out" : ""}
                  </span>
                  <Plus className="h-4 w-4 shrink-0" />
                </button>
              ))}
          </div>
        </details>
        <label className="block text-sm font-semibold">
          Review note {changed ? "(required for changes)" : "(required to reject)"}
          <textarea
            value={reason}
            maxLength={500}
            onChange={(event) => setReason(event.target.value)}
            className="mt-1 min-h-16 w-full rounded-md border border-border bg-card p-2 text-sm"
          />
        </label>
      </fieldset>
      {currentPreview && (
        <div className="rounded-md bg-secondary p-3 text-sm">
          <div className="flex justify-between">
            <span>Final total</span>
            <strong>{formatMinor(currentPreview.totalMinor, currentPreview.currency)}</strong>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Includes tax {formatMinor(currentPreview.taxMinor, currentPreview.currency)} and service{" "}
            {formatMinor(currentPreview.serviceChargeMinor, currentPreview.currency)}.
          </p>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Btn disabled={busy} onClick={onClose}>
          Review later
        </Btn>
        <Btn
          variant="danger"
          disabled={busy || !reason.trim()}
          onClick={() => void action("REJECT")}
        >
          Reject entire order
        </Btn>
        {currentPreview ? (
          <Btn
            variant="primary"
            disabled={busy || (changed && !reason.trim())}
            onClick={() => void action("ACCEPT")}
          >
            {busy ? "Saving…" : "Accept & send kitchen"}
          </Btn>
        ) : (
          <Btn
            variant="primary"
            disabled={
              busy ||
              !items.length ||
              items.some(
                (item) =>
                  !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 50,
              )
            }
            onClick={() => void action("PREVIEW")}
          >
            {busy ? "Checking…" : "Review final total"}
          </Btn>
        )}
      </div>
    </div>
  );
}
