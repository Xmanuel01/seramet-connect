/**
 * Actionable operational alerts (docs/hybrid/phase-6/MONITORING.md).
 *
 * Alerts are derived on request from data each side already keeps: the hub from its own
 * diagnostics, the cloud from its installation monitor and Phase 4 tables. Nothing new polls,
 * nothing new is stored, and each alert says what to do. Thresholds are operational policy with
 * documented defaults, overridable per deployment, not per restaurant.
 */
export type AlertSeverity = "INFO" | "WARNING" | "CRITICAL";
export type OperationalAlert = {
  code: string;
  severity: AlertSeverity;
  message: string;
  action: string;
  branchId?: string;
  deviceId?: string;
};

export type AlertThresholds = {
  hubSilentWarningMinutes: number;
  hubSilentCriticalMinutes: number;
  syncLagWarningEvents: number;
  heldUploadWarningMinutes: number;
  backupWarningHours: number;
  freeDiskWarningBytes: number;
  credentialExpiryWarningDays: number;
};

export const defaultAlertThresholds: AlertThresholds = {
  hubSilentWarningMinutes: 15,
  hubSilentCriticalMinutes: 120,
  syncLagWarningEvents: 500,
  heldUploadWarningMinutes: 30,
  backupWarningHours: 26,
  freeDiskWarningBytes: 2 * 1024 ** 3,
  credentialExpiryWarningDays: 14,
};

const minutesSince = (iso: string | null | undefined, now: Date) =>
  iso ? (now.getTime() - Date.parse(iso)) / 60_000 : Number.POSITIVE_INFINITY;

/** Compares dotted numeric versions; non-numeric parts compare as 0. */
export function versionBelow(version: string, minimum: string) {
  const parse = (value: string) => value.split(/[.+-]/).map((part) => Number(part) || 0);
  const [a, b] = [parse(version), parse(minimum)];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left !== right) return left < right;
  }
  return false;
}

export type HubSignals = {
  installationState: string;
  authorityMode: string | null;
  sync: { consecutive_failures?: unknown; last_success_at?: unknown } | null;
  outbound: { held: number; oldestCommittedAt: string | null };
  reconciliation: { business_date: string; status: string } | null;
  printing: Record<string, number>;
  backup: { created_at: string } | null;
  freeDiskBytes: number | null;
  integrityOk: boolean;
  migrationVerified: boolean | null;
  unverifiedPaymentReferences: number;
};

export function hubAlerts(
  signals: HubSignals,
  now = new Date(),
  thresholds: AlertThresholds = defaultAlertThresholds,
): OperationalAlert[] {
  const alerts: OperationalAlert[] = [];
  const trading = signals.authorityMode === "LOCAL_AUTHORITY";
  if (!signals.integrityOk)
    alerts.push({
      code: "DATABASE_INTEGRITY",
      severity: "CRITICAL",
      message: "The hub's database failed its integrity check",
      action: "Stop selling on this hub and follow the disaster recovery manual (restore)",
    });
  if (signals.migrationVerified === false)
    alerts.push({
      code: "MIGRATION_MISMATCH",
      severity: "CRITICAL",
      message: "The hub's data does not match the cloud",
      action: "Review the migration report; do not activate this hub",
    });
  if (Number(signals.sync?.consecutive_failures ?? 0) >= 3)
    alerts.push({
      code: "SYNC_FAILING",
      severity: trading ? "CRITICAL" : "WARNING",
      message: `Synchronisation failed ${Number(signals.sync?.consecutive_failures)} times in a row`,
      action: "Check the internet connection; sales keep working and upload when it returns",
    });
  if (
    signals.outbound.held > 0 &&
    minutesSince(signals.outbound.oldestCommittedAt, now) > thresholds.heldUploadWarningMinutes
  )
    alerts.push({
      code: "UPLOAD_DELAYED",
      severity: "WARNING",
      message: `${signals.outbound.held} sale step(s) are waiting to upload`,
      action: "Keep the hub on and connected; do not uninstall or replace it until they upload",
    });
  if (signals.reconciliation && signals.reconciliation.status !== "BALANCED")
    alerts.push({
      code: "RECONCILIATION_DISCREPANCY",
      severity: "CRITICAL",
      message: `Business day ${signals.reconciliation.business_date} did not balance with the cloud (${signals.reconciliation.status})`,
      action: "Open the reconciliation report and resolve every difference before closing the day",
    });
  const failedPrints = (signals.printing["FAILED"] ?? 0) + (signals.printing["UNCERTAIN"] ?? 0);
  if (failedPrints > 0)
    alerts.push({
      code: "PRINTING_FAILED",
      severity: "WARNING",
      message: `${failedPrints} print job(s) failed or may not have printed`,
      action: "Check the printer and review each job before reprinting (never reprint blindly)",
    });
  if (
    signals.installationState === "READY" &&
    minutesSince(signals.backup?.created_at, now) > thresholds.backupWarningHours * 60
  )
    alerts.push({
      code: "BACKUP_STALE",
      severity: trading ? "CRITICAL" : "WARNING",
      message: signals.backup
        ? `The last backup is from ${signals.backup.created_at}`
        : "This hub has no backup yet",
      action: "Take a backup now (Seramet runtime: backup) and check backup storage",
    });
  if (signals.freeDiskBytes !== null && signals.freeDiskBytes < thresholds.freeDiskWarningBytes)
    alerts.push({
      code: "DISK_LOW",
      severity: "WARNING",
      message: "The hub's disk is nearly full",
      action: "Free disk space; the hub refuses new work before the disk fills",
    });
  if (signals.unverifiedPaymentReferences > 0)
    alerts.push({
      code: "PAYMENT_REFERENCES_UNVERIFIED",
      severity: "INFO",
      message: `${signals.unverifiedPaymentReferences} M-Pesa reference(s) recorded offline await verification`,
      action: "They verify when the hub reconnects; review any the cloud rejects",
    });
  return alerts;
}

export type FleetDevice = {
  id: string;
  branchId: string;
  status: string;
  appVersion: unknown;
  lag: number | null;
  lastSeenAt: unknown;
  credentialExpiresAt: string;
  failures: { retrying: number; quarantined: number };
};

export type BranchSignals = {
  branchId: string;
  authorityHeld: boolean;
  openConflicts: number;
  criticalConflicts: number;
  latestReconciliation: { businessDate: string; status: string } | null;
  staleUnverifiedReferences: number;
};

export function fleetAlerts(
  input: {
    devices: readonly FleetDevice[];
    branches: readonly BranchSignals[];
    minimumRuntimeVersion?: string | undefined;
  },
  now = new Date(),
  thresholds: AlertThresholds = defaultAlertThresholds,
): OperationalAlert[] {
  const alerts: OperationalAlert[] = [];
  const authority = new Map(
    input.branches.map((branch) => [branch.branchId, branch.authorityHeld]),
  );
  for (const device of input.devices) {
    if (device.status !== "ACTIVE") continue;
    const scope = { branchId: device.branchId, deviceId: device.id };
    const silent = minutesSince(device.lastSeenAt as string | null, now);
    if (silent > thresholds.hubSilentWarningMinutes)
      alerts.push({
        ...scope,
        code: "HUB_UNREACHABLE",
        severity:
          silent > thresholds.hubSilentCriticalMinutes && authority.get(device.branchId)
            ? "CRITICAL"
            : "WARNING",
        message: Number.isFinite(silent)
          ? `The branch hub has not been heard from for ${Math.round(silent)} minutes`
          : "The branch hub has never connected",
        action: "Check the hub's power and internet; its sales upload when it reconnects",
      });
    if ((device.lag ?? 0) > thresholds.syncLagWarningEvents)
      alerts.push({
        ...scope,
        code: "SYNC_DELAY",
        severity: "WARNING",
        message: `The hub is ${device.lag} changes behind the cloud`,
        action: "Leave the hub connected to catch up; check its synchronisation status",
      });
    if (device.failures.quarantined > 0)
      alerts.push({
        ...scope,
        code: "EVENTS_QUARANTINED",
        severity: "CRITICAL",
        message: `${device.failures.quarantined} change(s) could not be applied on the hub`,
        action: "Review them in the synchronisation monitor and resolve each one",
      });
    const expiresInDays = (Date.parse(device.credentialExpiresAt) - now.getTime()) / 86_400_000;
    if (expiresInDays < thresholds.credentialExpiryWarningDays)
      alerts.push({
        ...scope,
        code: "CREDENTIAL_EXPIRING",
        severity: expiresInDays < 2 ? "CRITICAL" : "WARNING",
        message: `The hub's credential expires in ${Math.max(0, Math.floor(expiresInDays))} day(s)`,
        action: "Keep the hub online so it rotates its credential, or re-enrol it",
      });
    if (
      input.minimumRuntimeVersion &&
      typeof device.appVersion === "string" &&
      versionBelow(device.appVersion, input.minimumRuntimeVersion)
    )
      alerts.push({
        ...scope,
        code: "SOFTWARE_OUTDATED",
        severity: "WARNING",
        message: `The hub runs ${device.appVersion}; ${input.minimumRuntimeVersion} or later is required`,
        action: "Install the current Seramet installer on the hub (an upgrade keeps its data)",
      });
  }
  for (const branch of input.branches) {
    if (branch.openConflicts > 0)
      alerts.push({
        branchId: branch.branchId,
        code: "CONFLICTS_OPEN",
        severity: branch.criticalConflicts > 0 ? "CRITICAL" : "WARNING",
        message: `${branch.openConflicts} synchronisation conflict(s) await review`,
        action: "Open the conflict review and decide each one",
      });
    if (branch.latestReconciliation && branch.latestReconciliation.status !== "BALANCED")
      alerts.push({
        branchId: branch.branchId,
        code: "RECONCILIATION_DISCREPANCY",
        severity: "CRITICAL",
        message: `Business day ${branch.latestReconciliation.businessDate} did not balance (${branch.latestReconciliation.status})`,
        action: "Review the day's reconciliation before closing the period",
      });
    if (branch.staleUnverifiedReferences > 0)
      alerts.push({
        branchId: branch.branchId,
        code: "PAYMENT_REFERENCES_UNVERIFIED",
        severity: "WARNING",
        message: `${branch.staleUnverifiedReferences} offline payment reference(s) unverified for over a day`,
        action: "Match them to provider statements or decide them in the payment reference review",
      });
  }
  const rank = { CRITICAL: 0, WARNING: 1, INFO: 2 } as const;
  return alerts.sort((left, right) => rank[left.severity] - rank[right.severity]);
}
