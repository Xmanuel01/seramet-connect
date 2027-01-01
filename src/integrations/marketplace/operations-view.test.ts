import { describe, expect, it } from "vitest";
import {
  restorationTime,
  dishUpdate,
  prepCountdown,
  storeBusy,
  storeState,
  orderStage,
  matchesMarketplaceReceiptDate,
  marketplacePreparationLabel,
} from "./operations-view";
import type { ExternalResourceMapping } from "@/integrations/runtime/models";
import type { TransactionState } from "@/lib/transaction-engine";

describe("marketplace staff controls", () => {
  it("filters receipt dates inclusively in the restaurant timezone", () => {
    const receipt = "2026-12-14T22:30:00Z";
    expect(
      matchesMarketplaceReceiptDate(receipt, "2026-12-15", "2026-12-15", "Africa/Nairobi"),
    ).toBe(true);
    expect(
      matchesMarketplaceReceiptDate(receipt, "2026-12-14", "2026-12-14", "Africa/Nairobi"),
    ).toBe(false);
    expect(matchesMarketplaceReceiptDate(receipt, "", "", "Africa/Nairobi")).toBe(true);
    expect(matchesMarketplaceReceiptDate("invalid", "2026-12-14", "", "Africa/Nairobi")).toBe(
      false,
    );
  });

  it("keeps older unresolved orders visible without displaying growing prep delays", () => {
    const order = {
      status: "SENT_TO_KITCHEN",
      externalSource: {
        receivedAt: "2026-12-01T10:00:00Z",
        estimatedReadyAt: "2026-12-01T10:20:00Z",
        metadata: { acceptanceConfirmedAt: "2026-12-01T10:00:00Z" },
      },
    } as unknown as TransactionState["orders"][number];
    const now = new Date("2026-12-15T12:00:00Z");
    expect(marketplacePreparationLabel(order, now, "Africa/Nairobi", false)).toBe(
      "From an earlier day",
    );
    expect(marketplacePreparationLabel(order, now, "Africa/Nairobi", true)).toBe("Closed");
    order.externalSource!.scheduledFor = "2026-12-15T12:30:00Z";
    expect(marketplacePreparationLabel(order, now, "Africa/Nairobi", false)).toBe("30 min left");
  });

  it("restores at branch midnight rather than the browser's midnight", () => {
    expect(restorationTime("TODAY", new Date("2026-11-14T18:00:00Z"), "Africa/Nairobi")).toBe(
      "2026-11-14T21:00:00.000Z",
    );
    expect(restorationTime("TODAY", new Date("2026-11-01T04:30:00Z"), "America/New_York")).toBe(
      "2026-11-02T05:00:00.000Z",
    );
    expect(restorationTime("30", new Date("2026-11-14T18:00:00Z"), "Africa/Nairobi")).toBe(
      "2026-11-14T18:30:00.000Z",
    );
    expect(restorationTime("MANUAL", new Date(), "Africa/Nairobi")).toBeUndefined();
  });
  it("says a dish change is on its way or failed until the app confirms it", () => {
    const mapping = (syncStatus?: string) => ({ syncStatus }) as unknown as ExternalResourceMapping;
    expect(dishUpdate(mapping("PENDING"))).toBe("SENDING");
    expect(dishUpdate(mapping("SYNCING"))).toBe("SENDING");
    expect(dishUpdate(mapping("FAILED"))).toBe("FAILED");
    expect(dishUpdate(mapping("SYNCED"))).toBe("DONE");
    expect(dishUpdate()).toBe("DONE");
  });
  it("shows busy only while the app is adding time", () => {
    const store = (until: string) =>
      ({
        metadata: { busyMode: { extraMinutes: 15, until } },
      }) as unknown as ExternalResourceMapping;
    const now = new Date("2026-11-14T18:00:00Z");
    expect(storeBusy(store("2026-11-14T18:30:00Z"), now)).toEqual({
      extraMinutes: 15,
      until: "2026-11-14T18:30:00Z",
    });
    expect(storeBusy(store("2026-11-14T17:30:00Z"), now)).toBeUndefined();
    expect(storeBusy(undefined, now)).toBeUndefined();
  });
  it("calls a store open or paused only once the app confirmed it", () => {
    const now = new Date("2026-11-14T18:00:00Z");
    const store = (syncStatus: string, metadata: Record<string, unknown>) =>
      storeState({ syncStatus, metadata } as unknown as ExternalResourceMapping, now);
    expect(storeState(undefined, now)).toEqual({ label: "Not checked" });
    expect(store("SYNCED", { confirmedStoreStatus: "OPEN" })).toEqual({ label: "Open" });
    const pause = { status: "PAUSED", resumeAt: "2026-11-14T18:30:00Z" };
    expect(store("PENDING", { confirmedStoreStatus: "OPEN", storeOverride: pause }).label).toBe(
      "Updating",
    );
    expect(store("SYNCED", { confirmedStoreStatus: "PAUSED", storeOverride: pause })).toEqual({
      label: "Paused",
      note: { text: "Opens again", at: pause.resumeAt },
    });
    expect(store("FAILED", { confirmedStoreStatus: "OPEN", storeOverride: pause }).label).toBe(
      "Not updated",
    );
    // The app's own answer counts once it is newer than what was sent from here.
    const offline = {
      online: false,
      reason: "Too many missed orders",
      offlineUntil: "2026-11-14T19:00:00Z",
      checkedAt: "2026-11-14T17:58:00Z",
    };
    expect(store("SYNCED", { confirmedStoreStatus: "OPEN", providerStoreStatus: offline })).toEqual(
      {
        label: "Offline",
        note: { text: "Opens again", at: offline.offlineUntil },
        error: offline.reason,
      },
    );
    expect(
      store("SYNCED", {
        confirmedStoreStatus: "PAUSED",
        storeOverride: pause,
        providerStoreStatus: { online: true, checkedAt: offline.checkedAt },
      }),
    ).toEqual({ label: "Open" });
    expect(
      storeState(
        {
          syncStatus: "SYNCED",
          lastSyncedAt: "2026-11-14T17:59:00Z",
          metadata: { confirmedStoreStatus: "OPEN", providerStoreStatus: offline },
        } as unknown as ExternalResourceMapping,
        now,
      ),
    ).toEqual({ label: "Open" });
    // A pause that starts later leaves the store open until then.
    expect(
      store("PENDING", {
        confirmedStoreStatus: "OPEN",
        storeOverride: { ...pause, startsAt: "2026-11-14T18:10:00Z" },
      }),
    ).toEqual({ label: "Open", note: { text: "Pauses", at: "2026-11-14T18:10:00Z" } });
  });
  it("keeps payment independent from collection and shows the confirmed preparation deadline", () => {
    const order = {
      status: "PAID",
      externalSource: {
        estimatedReadyAt: "2026-11-14T18:25:00Z",
        metadata: { acceptanceConfirmedAt: "2026-11-14T18:00:00Z" },
      },
    } as unknown as TransactionState["orders"][number];
    expect(orderStage(order, [])).toBe("Preparing");
    expect(prepCountdown(order, new Date("2026-11-14T18:20:00Z"))).toBe("5 min left");
    expect(prepCountdown(order, new Date("2026-11-14T18:30:00Z"))).toBe("5 min late");
    order.externalSource!.pickedUpAt = "2026-11-14T18:26:00Z";
    expect(orderStage(order, [])).toBe("Collected");
  });
  it("shows rejected orders as closed rather than awaiting acceptance", () => {
    const order = {
      status: "CANCELLED",
      externalSource: { metadata: {} },
    } as unknown as TransactionState["orders"][number];
    expect(prepCountdown(order, new Date())).toBe("Closed");
  });
});
