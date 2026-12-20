# Production monitoring

Code: `src/hybrid/operational-alerts.ts`. Alerts are computed when someone asks for them, from
data already kept; nothing new polls, runs on a timer or is stored, so a branch that is not
being looked at costs nothing extra.

## Where to look

- Cloud, per restaurant: `GET /api/seramet/hybrid/sync/v1/monitor` (manager with device
  activation) returns `alerts` beside the device list.
- Hub: `GET /local/v1/diagnostics` (supervisor) or `SerametRuntime.exe status` returns `alerts`.

## Alerts

| Code                          | Where | Severity                                                   | Signal (directive §12)     | Action shown                                                 |
| ----------------------------- | ----- | ---------------------------------------------------------- | -------------------------- | ------------------------------------------------------------ |
| HUB_UNREACHABLE               | cloud | warning; critical if the hub holds sales and is silent 2 h | local server availability  | check power and internet                                     |
| SYNC_DELAY                    | cloud | warning (>500 events)                                      | synchronisation delay      | leave connected to catch up                                  |
| EVENTS_QUARANTINED            | cloud | critical                                                   | failed transactions/events | resolve in the monitor                                       |
| CREDENTIAL_EXPIRING           | cloud | warning/critical                                           | terminal connectivity      | keep online or re-enrol                                      |
| SOFTWARE_OUTDATED             | cloud | warning                                                    | software versions          | install current installer (`HYBRID_MINIMUM_RUNTIME_VERSION`) |
| CONFLICTS_OPEN                | cloud | warning; critical for HIGH                                 | conflicting events         | decide in conflict review                                    |
| RECONCILIATION_DISCREPANCY    | both  | critical                                                   | financial discrepancies    | resolve before closing the day                               |
| PAYMENT_REFERENCES_UNVERIFIED | both  | info (hub) / warning >24 h                                 | pending transactions       | match to statements                                          |
| DATABASE_INTEGRITY            | hub   | critical                                                   | database integrity         | stop selling, follow DR manual                               |
| MIGRATION_MISMATCH            | hub   | critical                                                   | database integrity         | review migration report, do not activate                     |
| SYNC_FAILING                  | hub   | warning; critical when trading                             | synchronisation            | check internet                                               |
| UPLOAD_DELAYED                | hub   | warning (>30 min)                                          | pending transactions       | keep hub on; do not replace it                               |
| PRINTING_FAILED               | hub   | warning                                                    | printing failures          | review each job before reprint                               |
| BACKUP_STALE                  | hub   | warning; critical when trading (>26 h)                     | backup status              | take a backup                                                |
| DISK_LOW                      | hub   | warning (<2 GiB)                                           | local storage growth       | free space                                                   |

Cloud resource consumption is watched through the existing Cloudflare and Supabase alerts
(Hyperdrive daily query limit e-mails, Supabase usage); see the [performance report](PERFORMANCE_REPORT.md).

## Not yet built

- Push delivery (e-mail/SMS) of critical alerts: alerts are pulled. A scheduled check would add
  cost and was left out on purpose; the existing daily summary e-mail is the natural carrier (TD-P6-ALERT-DELIVERY).
- A manager screen for alerts (part of R-1/R-5).
