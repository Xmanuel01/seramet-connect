# Monitoring

| Signal                                                                         | Source                                                                                  |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Pending outbound, held, uploaded by outcome, last upload, failures, next retry | till diagnostics (`GET diagnostics`, `upload` section; `local_sync_state`)              |
| Pending inbound, lag, last success                                             | till diagnostics (Phase 3) and cloud `inboundLag`                                       |
| Rejected / held / duplicate counts                                             | `hybrid_ingested_commands` by outcome; till `byOutcome`                                 |
| Conflicts by severity                                                          | `GET conflicts`, branch status `openConflicts`                                          |
| Reconciliation status                                                          | `hybrid_reconciliation_runs`, branch status `latestReconciliation`                      |
| Device status and freshness                                                    | branch status `devices[]`                                                               |
| Processing duration, batches, requests                                         | `UploadClient.stats`; Worker request logs                                               |
| Structured logs                                                                | `{"component":"hybrid-sync","outcome":…}` lines from the Worker (existing log pipeline) |

Alert thresholds are environment settings (`HYBRID_SYNC_STALE_SECONDS`,
`HYBRID_SYNC_OFFLINE_SECONDS`, `HYBRID_SYNC_PENDING_ALERT`), bounded with defaults. Alerts are
computed when the status is read; there is no push alerting and no dashboard yet (L-3).
Diagnostics never include payloads, tokens, payment references or card data.
