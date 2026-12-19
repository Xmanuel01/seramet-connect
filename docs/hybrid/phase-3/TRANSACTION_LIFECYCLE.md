# Local transaction lifecycle

## One command, one SQLite transaction

```mermaid
sequenceDiagram
  participant POS as POS (browser)
  participant API as Local API
  participant Q as Serial write queue
  participant S as LocalTransactionService
  participant R as commitMutation (shared)
  participant DB as SQLite
  POS->>API: POST /local/v1/transactions/mutate {action, payload, idempotencyKey}
  API->>API: host, origin, JSON, session checks
  API->>Q: enqueue
  Q->>S: execute
  S->>S: policy (eligible offline?), authority (LOCAL_AUTHORITY epoch+token), disk space,<br/>recent online confirmation for sensitive steps, cash-only tender, owned records, permissions, branch scope
  S->>R: commitMutation(namespace = installation)
  R->>DB: BEGIN IMMEDIATE
  R->>DB: business records, inventory, ledger, kitchen print obligations
  R->>DB: mutation_commits (idempotency), audit, domain_events (Phase 2 capture)
  R->>DB: local_outbound_commands (fenced by epoch+token), local_owned_records, local_documents
  R->>DB: COMMIT (synchronous=FULL: WAL synced)
  R-->>S: state, revision, duplicate?
  S-->>API: result + localSequence + authorityEpoch
  API-->>POS: 200
  API--)POS: SSE "committed" (other screens refresh)
  Note over API: print worker picks up new kitchen obligations after the commit
```

Everything in the commit succeeds or nothing does. The response is sent only after `COMMIT`
returns, and `synchronous=FULL` means the commit is on disk by then.

## Guarantees and how they are tested

| Guarantee                                 | Mechanism                                                                                                        | Evidence                                                                                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| An acknowledged command is never lost     | Acknowledge after COMMIT; WAL + FULL sync                                                                        | Crash test: SIGKILL during 60 concurrent orders; every acknowledged order present after restart   |
| No partial commit                         | One transaction for records, events, outbox, owned markers, documents                                            | Crash test: orders = owned markers = outbox rows = order aggregates in events                     |
| No duplicate order or payment on retry    | `mutation_commits` idempotency (same key → stored result; different body → refused)                              | Business day: 32 lost-response retries returned `duplicate: true`, no extra rows; API test replay |
| Upload order is total and gap-free        | `local_outbound_commands.local_sequence` is the rowid of the commit                                              | Business day (342 commits, 1..342) and crash test                                                 |
| A commit under a revoked grant fails      | `authority_epoch` is NOT NULL and computed inside the INSERT from the current grant                              | Recovery test "fails a commit made under a stale grant and leaves nothing behind"                 |
| Local and cloud identifiers never collide | Installation record namespace `ORD-L7XXXXXX-00001` from SHA-256(tenant, device); UUIDs for command and event ids | Unit and recovery tests; cloud identifiers unchanged                                              |
| A restored backup cannot reissue a number | Restore moves the installation to a new namespace                                                                | Recovery test "restores a verified backup without reissuing numbers…"                             |

## Identifiers

- Command id and event ids: random UUIDs, globally unique, compatible with the Phase 2 event
  contract (`event_id`).
- Business record ids keep the engine's readable format with the installation namespace:
  `ORD-LXXXXXXX-00001`, `BILL-LXXXXXXX-00001`, `PAY-…`, `REC-…`, `JE-…`. The cloud keeps `ORD-00001`.
- The record id is also the number shown to the customer, as it is in the cloud today. Phase 3
  does not introduce a separate customer-facing number series (TD-PNNN-DOCUMENT-NUMBERS); the
  namespace makes the local series unique and offline-safe.

## Outcomes the POS sees

`200` committed (or `duplicate: true` for a replay), `409 LOCAL_WRITE_AUTHORITY_REQUIRED`,
`409 LOCAL_WRITE_AUTHORITY_CHANGED`, `409 RECORD_OWNED_BY_CLOUD`,
`409 EXTERNAL_PAYMENT_UNAVAILABLE_OFFLINE`, `403 ONLINE_VERIFICATION_REQUIRED`,
`422 NOT_ELIGIBLE_OFFLINE`, `422 VALIDATION_FAILED` (a business rule refused it),
`507 INSUFFICIENT_DISK_SPACE`, `503 BUSY` (write queue full). None of these is a connectivity error; the
[routing module](FRONTEND_ROUTING.md) classifies them as business refusals.
