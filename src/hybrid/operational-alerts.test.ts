import { describe, expect, it } from "vitest";
import { fleetAlerts, hubAlerts, versionBelow, type HubSignals } from "@/hybrid/operational-alerts";

const now = new Date("2026-12-20T12:00:00Z");
const healthy: HubSignals = {
  installationState: "READY",
  authorityMode: "LOCAL_AUTHORITY",
  sync: { consecutive_failures: 0 },
  outbound: { held: 0, oldestCommittedAt: null },
  reconciliation: { business_date: "2026-12-19", status: "BALANCED" },
  printing: { SENT: 40 },
  backup: { created_at: "2026-12-20T11:00:00Z" },
  freeDiskBytes: 50 * 1024 ** 3,
  integrityOk: true,
  migrationVerified: true,
  unverifiedPaymentReferences: 0,
};

describe("hub alerts", () => {
  it("raises nothing for a healthy hub", () => {
    expect(hubAlerts(healthy, now)).toEqual([]);
  });

  it("names the action for each failure a manager can act on", () => {
    const alerts = hubAlerts(
      {
        ...healthy,
        integrityOk: false,
        migrationVerified: false,
        sync: { consecutive_failures: 5 },
        outbound: { held: 12, oldestCommittedAt: "2026-12-20T10:00:00Z" },
        reconciliation: { business_date: "2026-12-19", status: "DISCREPANCIES" },
        printing: { FAILED: 1, UNCERTAIN: 2 },
        backup: { created_at: "2026-12-18T09:00:00Z" },
        freeDiskBytes: 1024,
        unverifiedPaymentReferences: 3,
      },
      now,
    );
    expect(alerts.map((alert) => alert.code)).toEqual([
      "DATABASE_INTEGRITY",
      "MIGRATION_MISMATCH",
      "SYNC_FAILING",
      "UPLOAD_DELAYED",
      "RECONCILIATION_DISCREPANCY",
      "PRINTING_FAILED",
      "BACKUP_STALE",
      "DISK_LOW",
      "PAYMENT_REFERENCES_UNVERIFIED",
    ]);
    expect(alerts.every((alert) => alert.action.length > 10)).toBe(true);
    expect(alerts.find((alert) => alert.code === "BACKUP_STALE")?.severity).toBe("CRITICAL");
  });
});

describe("fleet alerts", () => {
  const device = {
    id: "hub-1",
    branchId: "westlands",
    status: "ACTIVE",
    appVersion: "0.5.0",
    lag: 0,
    lastSeenAt: "2026-12-20T11:58:00Z",
    credentialExpiresAt: "2027-03-01T00:00:00Z",
    failures: { retrying: 0, quarantined: 0 },
  };
  const branch = {
    branchId: "westlands",
    authorityHeld: true,
    openConflicts: 0,
    criticalConflicts: 0,
    latestReconciliation: { businessDate: "2026-12-19", status: "BALANCED" },
    staleUnverifiedReferences: 0,
  };

  it("is quiet for a healthy branch and loud for a silent hub holding sales", () => {
    expect(fleetAlerts({ devices: [device], branches: [branch] }, now)).toEqual([]);
    const alerts = fleetAlerts(
      {
        devices: [{ ...device, lastSeenAt: "2026-12-20T08:00:00Z", lag: 900, appVersion: "0.4.9" }],
        branches: [{ ...branch, openConflicts: 2, criticalConflicts: 1 }],
        minimumRuntimeVersion: "0.5.0",
      },
      now,
    );
    expect(alerts[0]).toMatchObject({ severity: "CRITICAL" });
    expect(alerts.map((alert) => alert.code).sort()).toEqual([
      "CONFLICTS_OPEN",
      "HUB_UNREACHABLE",
      "SOFTWARE_OUTDATED",
      "SYNC_DELAY",
    ]);
  });

  it("compares runtime versions numerically", () => {
    expect(versionBelow("0.10.0", "0.9.0")).toBe(false);
    expect(versionBelow("0.9.9", "0.10.0")).toBe(true);
  });
});
