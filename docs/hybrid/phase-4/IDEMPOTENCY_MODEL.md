# Idempotency model

**Business effects happen at most once per till command, and at least once if the command is
ever accepted.** Network delivery is at-least-once; exactly-once network delivery is not claimed.

| Layer                 | Key                                                                                                               | Scope and retention                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Till API request      | `idempotencyKey` → `mutation_commits` (same migrations as the cloud, in SQLite)                                   | a retried request returns the first result               |
| Till outbound queue   | `local_outbound_commands.command_id` (unique) and `idempotency_key` (unique)                                      | kept after upload; never deleted by Phase 4              |
| Cloud ingestion       | `hybrid_ingested_commands` PK `(tenant, device, upload_sequence)`, unique `(tenant, command_id)`                  | kept indefinitely (financial protection, not a cache)    |
| Cloud business effect | `commitMutation` idempotency key `hybrid:<device>:<key>` and request hash in `mutation_commits`                   | the existing cloud idempotency store                     |
| Record identity       | installation namespace `ORD-L<7>-00001`, ids seeded from the command id during replay                             | the same ids on both sides                               |
| Payment references    | unique `(tenant, payment method, normalised reference)` in `hybrid_payment_references`; unique per method locally | a code is used once across all tills                     |
| Inbox                 | `local_inbox_applied` (item id)                                                                                   | an inbox message is applied once even if delivered twice |

Covered actions: everything in the Phase 3 local command policy — order create, amend, hold,
release, send, serve, cancel, void; bills, splits, merges; settlement and configured payments;
drawers and cash movements; refunds (request, approve, reject, pay out); delivery assignment and
rider collections; wastage. Payment callbacks and marketplace webhooks stay in the cloud with
their existing provider-level deduplication.

## Cases

| Case                                                             | What happens                                                                                                                         | Test                                                      |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| Response lost after the cloud committed                          | resend → `DUPLICATE`, same result                                                                                                    | "survives lost acknowledgements and a restart mid-upload" |
| Whole queue uploaded twice                                       | every command `DUPLICATE`, cloud unchanged                                                                                           | "replays an offline trading session … once"               |
| Same key, different payload                                      | 409 `COMMAND_ID_REUSED` (cloud) / idempotency mismatch (till)                                                                        | contract + Phase 3 tests                                  |
| Restored outdated backup re-sends old commands under new numbers | `DUPLICATE` aliases; no second effect                                                                                                | "a till restored from an outdated backup"                 |
| Replacement device                                               | new installation, new namespace and new upload sequence; the old device's commands are keyed by the old device id and cannot collide | by construction (not separately tested)                   |
| Same M-Pesa code entered twice                                   | refused locally; across tills held as `PAYMENT_REFERENCE` conflict                                                                   | "settles an M-Pesa bill only after …" (local refusal)     |
