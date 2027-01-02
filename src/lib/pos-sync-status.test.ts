import { describe, expect, it } from "vitest";
import {
  CONNECTION_SETTLE_MS,
  connectionPresentation,
  connectionSettleDelay,
  syncActivityLabel,
} from "./pos-sync-status";

describe("POS connectivity and synchronization display", () => {
  it("keeps stable online connectivity during server-side saves", () => {
    expect(connectionPresentation("synced")).toMatchObject({ health: "online", label: "Online" });
    expect(syncActivityLabel("synced", 1, 0)).toBe("Saving");
    expect(syncActivityLabel("synced", 0, 0)).toBeNull();
  });

  it("distinguishes reconnecting, active saves and verified online operation", () => {
    expect(connectionPresentation("reconnecting")).toMatchObject({
      label: "Reconnecting",
      health: "connecting",
    });
    expect(connectionPresentation("syncing")).toMatchObject({
      label: "Online",
      health: "online",
    });
    expect(connectionPresentation("offline")).toMatchObject({
      label: "Offline",
      health: "offline",
    });
  });

  it("shows offline work separately even when the connection is healthy", () => {
    expect(connectionPresentation("synced").label).toBe("Online");
    expect(syncActivityLabel("synced", 0, 3)).toBe("3 offline commands pending");
    expect(syncActivityLabel("synced", 0, 1, true)).toBe("Replaying 1 offline command");
    expect(syncActivityLabel("synced", 1, 2)).toBe("Saving · 2 offline commands pending");
  });

  it("never mislabels a server failure or conflict as an internet outage", () => {
    expect(connectionPresentation("error").label).toBe("Connection unstable");
    expect(connectionPresentation("service-error")).toEqual({
      label: "Service unavailable",
      health: "warning",
    });
    expect(connectionPresentation("conflict").label).toBe("Sync conflict");
    expect(connectionPresentation("offline").label).toBe("Offline");
    expect(connectionPresentation("loading").label).toBe("Connecting");
  });

  it("holds back a short drop but shows a recovery at once", () => {
    const online = connectionPresentation("synced");
    const offline = connectionPresentation("offline");
    const unstable = connectionPresentation("error");
    expect(connectionSettleDelay(online, offline)).toBe(CONNECTION_SETTLE_MS);
    expect(connectionSettleDelay(online, unstable)).toBe(CONNECTION_SETTLE_MS);
    expect(connectionSettleDelay(offline, online)).toBe(0);
    expect(connectionSettleDelay(online, connectionPresentation("conflict"))).toBe(0);
    expect(connectionSettleDelay(online, connectionPresentation("syncing"))).toBeNull();
  });
});
