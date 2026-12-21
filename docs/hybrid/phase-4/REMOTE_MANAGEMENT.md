# Remote management and data freshness

Managers keep using Seramet from phones and computers against the cloud. The cloud shows what
the tills have uploaded, and says how old it is.

`GET branches/{id}/status` (staff session, `devices.activate`, branch-scoped) returns:

| Field                                                                         | Meaning                                                                                                                                                        |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authority`                                                                   | CLOUD or LOCAL, epoch, device                                                                                                                                  |
| `devices[].connectivity`                                                      | `ONLINE` (seen within `HYBRID_SYNC_STALE_SECONDS`, default 120 s), `STALE`, `OFFLINE` (beyond `HYBRID_SYNC_OFFLINE_SECONDS`, default 900 s), `NEVER_CONNECTED` |
| `devices[].lastSeenAt`, `lastUploadAt`                                        | last successful contact and upload                                                                                                                             |
| `devices[].pendingUpload`                                                     | count the till last reported, with `reportedAt` (a known-old figure, never presented as live)                                                                  |
| `devices[].inboundLag`                                                        | events the till has not pulled yet                                                                                                                             |
| `devices[].heldForReview`, `unverifiedPaymentReferences`, `undeliveredOrders` | review work                                                                                                                                                    |
| `devices[].alerts`                                                            | `TILL_OFFLINE`, `UPLOAD_BACKLOG` (≥ `HYBRID_SYNC_PENDING_ALERT`, default 50), `COMMANDS_HELD_FOR_REVIEW`, `ORDERS_NOT_DELIVERED_TO_TILL`                       |
| `openConflicts`                                                               | by severity                                                                                                                                                    |
| `latestReconciliation`                                                        | date, status, time                                                                                                                                             |
| `reporting.complete`, `reporting.reasons`, `reporting.dataAsOf`               | whether cloud reports for the branch can be trusted as complete, why not, and as of when                                                                       |

Thresholds are environment settings, bounded and defaulted (`freshnessThresholds`), not
hardcoded figures. The endpoint is read on request only — no polling job and no realtime
subscription were added.

Existing dashboards and reports are unchanged and keep reading cloud data; **they do not yet
show the freshness fields** — there is no UI for this endpoint in Phase 4 (limitation L-3).
Remote actions that change transactions for a branch a till holds are fenced
(`HYBRID_WRITER_FENCED`); configuration changes reach the till as versioned events.
