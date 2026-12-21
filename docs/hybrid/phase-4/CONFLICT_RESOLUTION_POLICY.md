# Conflict resolution policy

Code: `src/hybrid/conflict-policy.ts` (types, severity, allowed actions),
`src/server/hybrid-ingestion.ts` (detection and resolution). Conflicts live in
`hybrid_sync_conflicts`; the held command's payload stays in `hybrid_ingested_commands` until it
is retried or dismissed. **Nothing financial is ever discarded automatically.**

## Detection

| Type                     | Raised when                                                                                                                           | Severity (financial domain) | Resolution                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------- |
| `BUSINESS_DIVERGENCE`    | replayed results differ from the till's fingerprints                                                                                  | CRITICAL                    | manual                                         |
| `AUTHORITY_FENCED`       | epoch unknown, of another device, wrong token, revoked/released beyond the accepted sequence, or fenced at commit                     | CRITICAL                    | manual                                         |
| `CLOSED_PERIOD`          | the database refuses an entry in a closed month (`PERIOD_CLOSED`) or a change to a closed day's invoice (`BUSINESS_DATE_CLOSED`)      | HIGH                        | manual (reopen through finance, then retry)    |
| `PERMISSION_REVOKED`     | the actor no longer exists, is inactive, unassigned or lacks the permission now                                                       | HIGH                        | manual                                         |
| `CLOCK_SKEW`             | till clock ahead of the cloud or before the grant                                                                                     | HIGH                        | manual                                         |
| `PAYMENT_REFERENCE`      | the same payment code was already used on another invoice or till                                                                     | HIGH                        | manual                                         |
| `BUSINESS_RULE_REJECTED` | the shared rules refuse the command (invalid state transition, stale version, duplicate id, tampered payload hash, ineligible action) | HIGH                        | manual                                         |
| `RECORD_OWNERSHIP`       | a write to a record owned by another writer                                                                                           | HIGH                        | manual                                         |
| `DEPENDENCY_BLOCKED`     | the command touches a record a held command created or changed                                                                        | MEDIUM                      | automatic when the blocking command is retried |

Concurrent modifications of the same record by the till and the cloud cannot happen while the
till holds the branch (the cloud is fenced). After a forced revocation they surface as
`AUTHORITY_FENCED` (cloud side) and `DEFERRED_LOCAL_AUTHORITY` (till side).

## Resolution (audited)

`POST conflicts/{id}/resolve {action, reason}` — staff session with `devices.activate` and
`payments.reconcile`, reason 8–500 characters.

- **RETRY** runs the original command again under its original idempotency key, so it can only
  ever count once. On success the commands that waited for it are retried in order. An
  `AUTHORITY_FENCED` command may be retried only once the branch is back under cloud authority,
  and then runs as an ordinary cloud write by that manager's decision. Writes
  `HYBRID_CONFLICT_RETRIED` to `audit_events`.
- **DISMISS** records the decision and reason (`HYBRID_CONFLICT_DISMISSED`); the command never
  takes effect in the cloud. The money the till recorded for it then shows as a reconciliation
  discrepancy until finance corrects it with a compensating entry through the normal workflow.

Either way the till receives `CONFLICT_RESOLVED` in its inbox.

## Domain policies

| Domain                                                               | Policy                                                                                                                                                 |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Configuration and master data (menu, prices, taxes, staff, settings) | cloud-authoritative, versioned events, effective on receipt; never edited on the till                                                                  |
| Orders, invoices, refunds                                            | one owner per record (the creator), validated state transitions through the shared rules; no field merging                                             |
| Payments, receipts, journals, cash movements                         | immutable, idempotent; corrections only by compensating entries; never last-write-wins                                                                 |
| Inventory                                                            | movements replicate; balances are derived (not fingerprinted) and recomputed from movements                                                            |
| Staff permissions                                                    | cloud-authoritative; the till's cached authorisation expires (72 h sign-in, 12 h for sensitive actions); the cloud re-checks the actor on every replay |
| Non-critical metadata                                                | version check (newer cloud version wins on the till) only for cloud-owned, non-financial records                                                       |

The per-entity choices are in the [data ownership matrix](DATA_OWNERSHIP_MATRIX.md).
