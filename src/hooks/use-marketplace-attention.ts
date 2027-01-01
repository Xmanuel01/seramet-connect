import { useCallback, useEffect, useRef, useState } from "react";
import { useAppContext } from "@/lib/app-context";
import { permissions } from "@/platform/permissions";
import { getSerametAccessToken } from "@/lib/access-token";
import { watchMarketplaceAttention } from "@/hooks/marketplace-attention-watch";
import { playOrderAlert, readMuted, saveMuted, unlockSound } from "@/hooks/order-alert-sound";
import { printDueAppReceipts, type AppReceiptToPrint } from "@/lib/app-receipt-printing";
import type { WaitingAppOrder } from "@/integrations/marketplace/attention";

/** How often the alert sounds while an app order still has no answer. */
const SOUND_EVERY_MS = 8_000;
/** While the app is confirming an answer, its result is checked this often. */
const CONFIRM_EVERY_MS = 3_000;

export function useMarketplaceAttention() {
  const { activeTenantId, branchId, currentUser, hasPermission, isAllBranches, salesTerminal } =
    useAppContext();
  const [orders, setOrders] = useState<WaitingAppOrder[]>([]);
  const [ordersScope, setOrdersScope] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const loader = useRef<() => void>(() => undefined);
  const enabled = hasPermission(permissions.integrationsOrdersManage) && !isAllBranches;
  const key = `seramet-marketplace-sound:${activeTenantId}:${branchId}:${currentUser.id}`;
  const [muted, setMuted] = useState(() => readMuted(key));
  useEffect(() => setMuted(readMuted(key)), [key]);

  useEffect(() => {
    if (!enabled) return;
    return unlockSound();
  }, [enabled]);

  useEffect(() => {
    setOrders([]);
    setUnavailable(false);
  }, [key, enabled]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false,
      busy = false,
      again = false;
    const controller = new AbortController();
    const load = async () => {
      // A read already under way may have missed what just changed, so one more follows it.
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        const token = getSerametAccessToken();
        const response = await fetch(
          `/api/seramet/integrations/marketplace/attention?branchId=${encodeURIComponent(branchId)}`,
          {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
            headers: {
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              "x-seramet-tenant-id": activeTenantId,
              "x-seramet-user-id": currentUser.id,
              "x-seramet-branch-id": branchId,
            },
          },
        );
        if (!response.ok) throw new Error("Order alerts unavailable");
        const payload = (await response.json()) as {
          orders: WaitingAppOrder[];
          receipts: AppReceiptToPrint[];
        };
        if (cancelled) return;
        void printDueAppReceipts(payload.receipts, { tenantId: activeTenantId, branchId });
        setOrders(payload.orders);
        setOrdersScope(key);
        setUnavailable(false);
      } catch {
        if (!cancelled) setUnavailable(true);
      } finally {
        busy = false;
        if (again && !cancelled) {
          again = false;
          void load();
        }
      }
    };
    loader.current = () => void load();
    // A till that is minimised still hears a new order.
    const stop = watchMarketplaceAttention(load, undefined, { liveWhileHidden: salesTerminal });
    return () => {
      cancelled = true;
      controller.abort();
      stop();
    };
  }, [activeTenantId, branchId, currentUser.id, enabled, key, salesTerminal]);

  const waiting = enabled && ordersScope === key ? orders : [];
  const confirming = waiting.some((order) => order.answer?.state === "SENDING");
  const unanswered = waiting.some(
    (order) => order.step === "ANSWER" && order.answer?.state !== "SENDING",
  );
  // Joins a read already running instead of restarting it, so a slow one still finishes.
  const refresh = useCallback(() => loader.current(), []);

  useEffect(() => {
    if (!confirming) return;
    const timer = window.setInterval(refresh, CONFIRM_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [confirming, refresh]);

  useEffect(() => {
    if (!unanswered || muted) return;
    playOrderAlert();
    const timer = window.setInterval(playOrderAlert, SOUND_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [unanswered, muted]);

  return {
    orders: waiting,
    sound: !muted,
    toggleSound: () => {
      saveMuted(key, !muted);
      setMuted(!muted);
    },
    enabled,
    unavailable,
    refresh,
  };
}
