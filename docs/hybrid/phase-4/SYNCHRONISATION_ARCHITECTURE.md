# Synchronisation architecture

Phase 4 joins the Phase 2 cloud event stream (cloud → till) and the Phase 3 local outbound queue
(till → cloud) into one loop, without a new database, broker or backend. Supabase PostgreSQL stays
the system of record; the Cloudflare Worker serves the same `/api/seramet/hybrid/sync/v1/` API;
the till keeps SQLite.

## Components

```mermaid
flowchart LR
  subgraph Till["Till (Windows service, SQLite)"]
    POS[Local API] --> TS[LocalTransactionService\nshared rules + replay context]
    TS --> OUT[(local_outbound_commands\nupload_sequence, changes_json)]
    UC[UploadClient] --> OUT
    SC[SyncClient] --> IN[(local_inbound_events)]
    UC --> INBOX[(local_inbox_applied)]
  end
  subgraph Cloud["Cloudflare Worker → Hyperdrive → Supabase"]
    API[hybrid-sync-api] --> ING[IngestionService\nreplay via commitMutation]
    ING --> REPO[(authoritative records\n+ domain_events)]
    ING --> HIC[(hybrid_ingested_commands\nhybrid_sync_conflicts)]
    API --> AUTH[(hybrid_branch_authority\nhybrid_authority_epochs)]
    API --> OPS[(hybrid_payment_references\nhybrid_device_inbox\nhybrid_reconciliation_runs)]
    REPO --> EV[(domain_events)]
  end
  UC -- "POST commands (batches ≤ 50)" --> API
  UC -- "GET authority / inbox, POST confirm, release, references, reconciliation" --> API
  SC -- "GET events, snapshot records (Phase 2/3)" --> API
  EV --> SC
```

## The upload loop (one pass)

```mermaid
sequenceDiagram
  participant T as Till UploadClient
  participant W as Worker (hybrid-sync-api)
  participant DB as Postgres
  T->>W: GET authority
  W-->>T: epoch, status, token (only until confirmed)
  T->>T: number HELD commands 1,2,3… (durable)
  T->>W: POST commands {sequence n..n+k, payload, hash, epoch, token, changes}
  loop each command, in order
    W->>DB: check sequence, hash, epoch/token, clock, dependencies, actor
    W->>DB: commitMutation(replay context: till clock, seeded ids, namespace)
    Note over W,DB: writer guard + ingestion record + ingest_sequence in one batch
    W->>W: compare business fingerprints with the till's
  end
  W-->>T: per-command outcome (ACCEPTED, DUPLICATE, QUARANTINED, BLOCKED), stop if any
  T->>T: mark UPLOADED / REJECTED (kept, never deleted)
  T->>W: POST payment-references, GET inbox, POST inbox/ack
  T->>W: POST authority/release (only on handover, after everything uploaded)
```

## Command states on the till

```mermaid
stateDiagram-v2
  [*] --> HELD: committed locally (no cloud wait)
  HELD --> HELD: offline / retryable error (backoff with jitter)
  HELD --> UPLOADED: ACCEPTED or DUPLICATE
  HELD --> REJECTED: QUARANTINED or BLOCKED in the cloud
  REJECTED --> REJECTED: kept; inbox CONFLICT_RESOLVED records the decision
```

## Command states in the cloud

```mermaid
stateDiagram-v2
  [*] --> ACCEPTED: replayed, fingerprints match
  [*] --> DUPLICATE: same command id seen before
  [*] --> QUARANTINED: refused (hash, authority, clock, actor, rule, divergence, closed period)
  [*] --> BLOCKED: waits for a held command it depends on
  QUARANTINED --> RETRIED: manager RETRY succeeds (audited)
  BLOCKED --> RETRIED: cascade after the command it waited for
  QUARANTINED --> DISMISSED: manager DISMISS with reason (audited)
```

## Separation of concerns

- **Transport** (`upload-client.ts`, `sync-client.ts`, API handlers) moves numbered commands and
  events, retries with backoff and jitter, and never decides business outcomes.
- **Business effects** come only from `applyServerMutation` via
  `D1AuthoritativeTransactionRepository.commitMutation`, on both sides. The cloud never imports
  the till's results; it recomputes them (see [ADR P4-1](ARCHITECTURE_DECISIONS.md)).
- **Delivery** is at-least-once. **Business effects** are exactly-once per command, enforced by
  the cloud idempotency key `hybrid:<device>:<local key>` and the unique command id, inside the
  same database transaction as the effect. Exactly-once network delivery is not claimed.
- **Local sales never wait for the cloud.** A commit writes the outbound row in the same SQLite
  transaction; `UploadClient.kick()` starts an upload after a debounce (`sync.uploadDebounceMs`,
  default 1 s).

## Scheduling

| Mechanism                          | Where                                                                       | Default                                      |
| ---------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------- |
| Event-driven upload after a commit | `UploadClient.kick`                                                         | 1 s debounce                                 |
| Background upload pass             | `UploadClient.start`                                                        | on start, after each kick, on backoff expiry |
| Batch size                         | `sync.uploadBatchSize` (≤ 50, cloud limit)                                  | 50                                           |
| Retry                              | `retryDelayMs` (Phase 2 protocol): exponential with "equal jitter", bounded | 1 s base, 15 min cap                         |
| Inbound polling                    | Phase 3 `SyncClient`, adaptive idle polling                                 | `sync.minimumPollMs`/`maximumPollMs`         |
| Cloud rate limit                   | `hybrid-ingest:<tenant>:<device>`                                           | 60 requests/minute                           |

No new scheduled cloud job, realtime subscription or per-restaurant worker was added. Priorities
between data kinds are not configurable yet: every command uploads in order, which is required
for dependency ordering ([limitation L-10](KNOWN_LIMITATIONS.md)).
