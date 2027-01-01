import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { BellRing, Bike } from "lucide-react";
import { Btn } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useCrmApi } from "@/crm/use-crm";
import type { useMarketplaceAttention } from "@/hooks/use-marketplace-attention";
import { minutesUntilReady } from "@/integrations/marketplace/app-receipt";
import type { WaitingAppOrder } from "@/integrations/marketplace/attention";
import { useAppContext } from "@/lib/app-context";
import { formatMoney } from "@/lib/currency";
import { permissions } from "@/platform/permissions";

/** Any page can open an app order here: `new CustomEvent(REVIEW_APP_ORDER, { detail: orderId })`. */
export const REVIEW_APP_ORDER = "seramet:review-app-order";

const clock = (time: string) =>
  new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const dayOnly = { weekday: "short", day: "numeric", month: "short" } as const;

// Each page mounts its own shell, so what was put aside is remembered outside it.
const putAside = new Set<string>();
const asideKey = (order: WaitingAppOrder) => `${order.id}:${order.step}`;

/**
 * A new delivery-app order, on whichever page the cashier is: accept or reject it, then send it
 * to the kitchen once the app confirms. "Later" leaves a button in the top bar until it is done.
 */
export function AppOrderAlert({ feed }: { feed: ReturnType<typeof useMarketplaceAttention> }) {
  const [, redraw] = useState(0);
  const [chosen, setChosen] = useState("");
  const orders = feed.orders;
  const current =
    orders.find((order) => order.id === chosen) ??
    orders.find((order) => !putAside.has(asideKey(order)));
  const aside = orders.filter((order) => order !== current);

  useEffect(() => {
    const review = (event: Event) => setChosen(String((event as CustomEvent).detail ?? ""));
    window.addEventListener(REVIEW_APP_ORDER, review);
    return () => window.removeEventListener(REVIEW_APP_ORDER, review);
  }, []);

  const later = () => {
    if (current) putAside.add(asideKey(current));
    setChosen("");
    redraw((count) => count + 1);
  };

  if (!orders.length) return null;
  return (
    <>
      {!current && (
        <div className="pointer-events-none fixed inset-x-0 top-[max(0.375rem,env(safe-area-inset-top))] z-[45] flex justify-center px-3 print:hidden">
          <button
            type="button"
            onClick={() => setChosen(aside[0]!.id)}
            className="pointer-events-auto flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-[13px] font-semibold text-primary-foreground shadow-lg"
          >
            <BellRing aria-hidden className="h-4 w-4" />
            {aside.length === 1 ? "1 app order waiting" : `${aside.length} app orders waiting`}
          </button>
        </div>
      )}
      {current && (
        <AppOrderDialog
          key={asideKey(current)}
          order={current}
          more={aside.length}
          onLater={later}
          onAnswered={feed.refresh}
        />
      )}
    </>
  );
}

function AppOrderDialog({
  order,
  more,
  onLater,
  onAnswered,
}: {
  order: WaitingAppOrder;
  more: number;
  onLater: () => void;
  onAnswered: () => void;
}) {
  const { branchId, hasPermission } = useAppContext();
  const { command } = useCrmApi();
  const navigate = useNavigate();
  // Until the cashier types a time, it counts down to when the app expects the food.
  const [typedMinutes, setMinutes] = useState<number>();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [onTablet, setOnTablet] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const sending = order.answer?.state === "SENDING";
  const unconfirmed = order.answer?.state === "FAILED";
  const waited = Math.max(0, Math.floor((now - Date.parse(order.receivedAt)) / 60_000));
  const minutes = typedMinutes ?? minutesUntilReady(order.readyBy, now) ?? order.prepMinutes;
  const minutesValid =
    Number.isInteger(minutes) && minutes >= 1 && minutes <= order.maximumPrepMinutes;

  const answer = async (body: Record<string, unknown>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await command("/api/seramet/integrations/marketplace/decision", {
        branchId,
        orderId: order.id,
        ...body,
      });
      window.dispatchEvent(new Event("seramet:refresh"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't send the answer. Try again.");
    } finally {
      setBusy(false);
      onAnswered();
    }
  };
  const openInTill = (send: boolean) => {
    onLater();
    void navigate({ to: "/pos", search: { order: order.id, ...(send ? { send: true } : {}) } });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onLater()}>
      <DialogContent
        className="max-h-[90dvh] max-w-md overflow-y-auto"
        // It can open while someone is typing: no stray tap or Enter may answer or close it.
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Bike aria-hidden className="h-5 w-5 text-primary" />
            {order.step === "ANSWER" ? "New" : "Accepted"} {order.scheduledFor && "scheduled "}
            {order.app} order {order.reference}
          </DialogTitle>
          <DialogDescription>
            {order.customer} ·{" "}
            {order.step === "SEND"
              ? "Not in the kitchen yet"
              : waited < 1
                ? "Just now"
                : `Waiting ${waited} min`}
            {more > 0 ? ` · ${more} more waiting` : ""}
          </DialogDescription>
        </DialogHeader>
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {order.items.map((item, index) => (
            <li key={index} className="px-3 py-2">
              <span className="font-semibold">{item.quantity} ×</span> {item.name}
              {item.note && (
                <span className="block text-xs text-muted-foreground">{item.note}</span>
              )}
            </li>
          ))}
          <li className="flex justify-between px-3 py-2 font-semibold">
            <span>Total</span>
            <span>{formatMoney(order.total)}</span>
          </li>
        </ul>
        {order.note && <p className="text-sm">Note: {order.note}</p>}
        {order.scheduledFor && (
          <p className="rounded-md bg-info-soft px-3 py-2 text-sm font-semibold text-info">
            Scheduled for {new Date(order.scheduledFor).toLocaleDateString([], dayOnly)},{" "}
            {clock(order.scheduledFor)}
            {order.scheduledUntil && ` to ${clock(order.scheduledUntil)}`}
            {order.step === "ANSWER" && (
              <span className="block font-normal">
                {order.scheduledReleaseAt && Date.parse(order.scheduledReleaseAt) > now
                  ? `It comes back here at ${clock(order.scheduledReleaseAt)} to send to the kitchen.`
                  : "It needs to go to the kitchen now."}
                {order.scheduledReadyAt && ` Ready by ${clock(order.scheduledReadyAt)}.`}
              </span>
            )}
          </p>
        )}
        {order.deliverTo && <p className="text-sm">Deliver to: {order.deliverTo}</p>}
        {order.deliverBy && !order.scheduledFor && (
          <p className="text-sm">Deliver by {clock(order.deliverBy)}</p>
        )}
        {(error || unconfirmed) && !sending && (
          <p role="alert" className="text-sm text-danger">
            {error ||
              `${order.app} didn't confirm your ${order.answer!.decision === "ACCEPT" ? "acceptance" : "rejection"}. Try again.`}
          </p>
        )}

        {order.step === "SEND" && !hasPermission(permissions.ordersCreate) ? (
          <div className="grid gap-2">
            <p className="text-sm">Ask a cashier to send it to the kitchen from the till.</p>
            <Btn onClick={onLater}>OK</Btn>
          </div>
        ) : order.step === "SEND" ? (
          <div className="grid gap-2">
            <Btn variant="primary" className="h-11" onClick={() => openInTill(true)}>
              Send to kitchen
            </Btn>
            <div className="grid grid-cols-2 gap-2">
              <Btn onClick={() => openInTill(false)}>Change items first</Btn>
              <Btn onClick={onLater}>Later</Btn>
            </div>
          </div>
        ) : sending ? (
          <div className="grid gap-2">
            <p role="status" className="text-sm font-semibold">
              Waiting for {order.app} to confirm…
            </p>
            <Btn onClick={onLater}>Hide</Btn>
          </div>
        ) : rejecting ? (
          <div className="grid gap-3">
            <label className="text-sm font-semibold">
              Why are you rejecting it?
              <input
                value={reason}
                maxLength={500}
                onChange={(event) => setReason(event.target.value)}
                className="mt-1 block h-11 w-full rounded-md border border-border bg-card px-3 font-normal"
              />
            </label>
            {!order.canReject && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={onTablet}
                  onChange={(event) => setOnTablet(event.target.checked)}
                />
                I have rejected it on the {order.app} tablet. {order.app} can&apos;t be told from
                Seramet.
              </label>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Btn onClick={() => setRejecting(false)}>Back</Btn>
              <Btn
                variant="danger"
                disabled={busy || !reason.trim() || (!order.canReject && !onTablet)}
                onClick={() =>
                  void answer({
                    decision: "REJECT",
                    reason: reason.trim(),
                    ...(order.canReject ? {} : { rejectedInProviderApp: true }),
                  })
                }
              >
                Reject order
              </Btn>
            </div>
          </div>
        ) : (
          <div className="grid gap-3">
            {!order.scheduledFor && (
              <label className="flex items-center justify-between gap-3 text-sm font-semibold">
                <span>
                  Ready in minutes
                  {order.readyBy && (
                    <span className="block text-xs font-normal text-muted-foreground">
                      {order.app} expects it at {clock(order.readyBy)}
                    </span>
                  )}
                </span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={order.maximumPrepMinutes}
                  value={minutes}
                  onChange={(event) => setMinutes(Number(event.target.value))}
                  className="h-11 w-24 rounded-md border border-border bg-card px-3 font-normal"
                />
              </label>
            )}
            <Btn
              variant="primary"
              className="h-11"
              disabled={busy || !order.canAccept || !minutesValid}
              onClick={() => void answer({ decision: "ACCEPT", prepMinutes: minutes })}
            >
              {busy ? "Sending…" : unconfirmed ? "Try again" : "Accept order"}
            </Btn>
            <div className="grid grid-cols-2 gap-2">
              <Btn disabled={busy} onClick={() => setRejecting(true)}>
                Reject
              </Btn>
              <Btn onClick={onLater}>Later</Btn>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
