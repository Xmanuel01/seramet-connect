# Recovery procedures

| Failure                            | Behaviour                                                                                             | Evidence                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Internet outage (minutes to 72 h)  | sales commit locally; uploads back off with jitter; resume automatically on reconnect                 | 40-order session; 72-hour outage drill          |
| Repeated interruptions             | each pass resumes at the cloud's mark                                                                 | lost-acknowledgement drill                      |
| Cloud outage / 5xx                 | treated as retryable; nothing marked uploaded                                                         | transport tests (Phase 3), error classification |
| Lost acknowledgement               | resend → `DUPLICATE`                                                                                  | lost-acknowledgement drill                      |
| Till crash / restart mid-upload    | queue and numbers are durable; resume                                                                 | restart inside the lost-acknowledgement drill   |
| Cloud processing failure mid-batch | the batch statement is atomic per command; results before the failure stand                           | design; `CONCURRENT_CHANGE` stop                |
| Partial batch                      | per-command results; stop with reason                                                                 | all drills                                      |
| Duplicate events / commands        | idempotent                                                                                            | all drills                                      |
| Out-of-order or reused numbers     | `OUT_OF_ORDER` / `SEQUENCE_REUSED`, till renumbers                                                    | restored-backup drill                           |
| Expired or revoked credential      | 401/403, uploads stop, nothing lost; re-enrol (Phase 2/3)                                             | Phase 2/3 tests                                 |
| Invalid schema / tampered command  | batch refused (schema) or command held (hash, token, epoch, actor, fingerprints)                      | forged-upload drills (5 cases)                  |
| Database restoration (till)        | duplicates recognised, selling paused until a new epoch and inbound catch-up                          | restored-backup drill                           |
| Device replacement                 | new installation and namespace; old epoch force-revoked; old device's held commands remain reviewable | by design, not separately tested                |
| Conflicting authority              | forced revocation → `AUTHORITY_FENCED` review                                                         | forced-revocation drill                         |

## Dead letter / quarantine

Permanently refused commands are kept with their payload in `hybrid_ingested_commands`
(`QUARANTINED`/`BLOCKED`) and listed in `hybrid_sync_conflicts`; on the till they stay as
`REJECTED` rows with the conflict id. Nothing financial is deleted. Only RETRY or DISMISS by an
authorised manager closes them, audited.

## Operator runbook

1. `GET branches/{id}/status` — connectivity, backlog, alerts, held items.
2. `GET conflicts?branchId=…` — what is held and why (`detail` lists the differing records,
   missing permission, closing period, etc.).
3. Fix the cause (reopen a period, restore a permission, confirm a payment), then RETRY; or
   DISMISS with a reason and correct the money through finance.
4. Ask the till to reconcile the day; close the day once there are no blockers.
