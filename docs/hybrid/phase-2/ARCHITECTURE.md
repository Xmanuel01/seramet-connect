# Phase 2 architecture and decisions

## Existing architecture found (inspected at `d7877a20`)

| Mechanism                        | Where                                                                                      | What it already guarantees                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Authoritative transaction commit | `authoritative-transaction-repository.ts` `persistState`                                   | One SERIALIZABLE batch per command: records, `mutation_commits`, `realtime_events`, `audit_events`, follow-up `worker_jobs`. |
| Tenant revision                  | `tenant_state_read_models.revision`, `mutation_commits` `UNIQUE(tenant_id, base_revision)` | Commits of one restaurant are serialized; a racing commit gets 409.                                                          |
| Command idempotency              | `mutation_commits` (`idempotency_key`, `request_hash`, `actor_id`)                         | Retried command replays the stored result; same key with different request or actor is refused.                              |
| Transactional follow-ups         | `worker_jobs` inserted in the commit batch                                                 | Downstream work (order events, availability, recalculation) is durable with the sale.                                        |
| Integration outbox               | `integration_outbox`, `integration_dead_letters` (migration 0002)                          | Provider deliveries with lease, retry, dead letter.                                                                          |
| Real-time notices                | `realtime_events` + `realtime-api.ts`                                                      | 24-hour notices; replay cursor is `created_at` + id with an overlap window (timestamp-based, deliberately not reused here).  |
| Configuration revision           | `configuration_revisions` + `invalidateAuthoritativeConfiguration`                         | Per-restaurant revision bumped after configuration changes, best effort, not atomic with the change.                         |
| Device trust                     | `hardware_devices`, `device_credentials`, `pos-auth-service.ts`                            | Hashed device credentials, activation, revocation, expiry.                                                                   |
| Offline browser replay           | `src/offline/*`, `offline-sync-api.ts`                                                     | Cash-only browser queue replayed through the same idempotent commit.                                                         |
| Rate limiting                    | `rate-limit.ts`                                                                            | One statement per check.                                                                                                     |
| Scheduled maintenance            | `workers.ts` `scheduleDurableWork` (cron every minute)                                     | Bounded pruning of jobs and notices every ten minutes.                                                                       |
| Hybrid rollout (Phase 1)         | `rollout-contract.ts`, `hybrid-rollout-api.ts`                                             | Default-deny, tenant/branch/device scoped policy in `feature_flags`; audit; corrupt-record reset (#365).                     |

Gaps against the directive: no ordered, position-addressable event stream; no consumer
checkpoints; no installation identity separate from the browser till credential; no
consumer-aware retention; real-time replay relies on timestamps.

## Diagrams

### Current (before Phase 2)

```mermaid
flowchart LR
  Browser[Browser POS] -->|command + idempotency key| API[Worker API]
  API --> Commit[persistState: one SERIALIZABLE batch]
  Commit --> Records[(authoritative_records)]
  Commit --> Commits[(mutation_commits)]
  Commit --> Notices[(realtime_events, 24 h)]
  Commit --> Audit[(audit_events)]
  Commit --> Jobs[(worker_jobs)]
  Jobs --> Cron[Scheduled workers]
  Browser -->|timestamp cursor| Realtime[realtime-api]
  Realtime --> Notices
```

### Target after Phase 2

```mermaid
flowchart LR
  Browser[Browser POS, unchanged] --> API[Worker API]
  API --> Commit[persistState: same batch]
  Commit --> Records[(authoritative_records)]
  Commit --> RM[(tenant_state_read_models: revision, event_capture, event_sequence)]
  Commit -->|only while capture on| Events[(domain_events)]
  Admin[Manager session] -->|enroll / revoke / monitor| SyncAPI[Sync API v1]
  Installation[Future local installation] -->|installation credential| SyncAPI
  SyncAPI --> Devices[(sync_devices: checkpoint)]
  SyncAPI --> Failures[(sync_event_failures)]
  SyncAPI -->|read only| Events
  Cron[Hourly retention] --> Events
  Rollout[(feature_flags hybrid.rollout.v1: cloud-sync)] --> SyncAPI
```

### Commit sequence with capture on

```mermaid
sequenceDiagram
  participant W as Worker
  participant DB as PostgreSQL (SERIALIZABLE batch)
  W->>DB: SELECT revision, event_capture (existing read, one extra column)
  Note over W: derive one event per changed record
  W->>DB: INSERT mutation_commits (guard: capture unchanged)
  W->>DB: upsert records, realtime notice
  W->>DB: UPDATE read model SET revision+1, event_sequence+N WHERE revision = base
  W->>DB: INSERT domain_events SELECT ... positions event_sequence-N+1..event_sequence
  W->>DB: INSERT audit_events, worker_jobs
  DB-->>W: COMMIT (all or nothing)
```

## Architecture decision records

### ADR-P2-1: Derive events inside the existing commit, not in each feature

- **Decision:** generate events from the record diff `persistState` already computes and write
  them in its batch.
- **Why:** every transaction-state write already passes through this one function, so atomicity
  and "exactly one event per business change" hold by construction. Adding publish calls to
  each feature would duplicate business logic and could be forgotten.
- **Cost:** events describe record changes (with status transitions), not named intents such as
  "order confirmed"; the catalogue maps intents to transitions. Writes outside this path are not
  covered (ADR-P2-6).

### ADR-P2-2: One table is both event store and outbox

- **Decision:** `domain_events` is the only new event table. There is no separate outbox with
  delivery state.
- **Why:** consumers pull and keep their own checkpoint (`sync_devices.checkpoint_sequence`),
  so per-event delivery state would add a write per event per consumer. Failures, which are
  rare, are recorded per consumer in `sync_event_failures`.
- **Alternatives rejected:** separate `transactional_outbox` plus `domain_events` (double
  writes); reusing `realtime_events` (24-hour expiry, timestamp cursor, no positions);
  reusing `worker_jobs` (job semantics, cleared after success).

### ADR-P2-3: Per-restaurant positions on the read-model row

- **Decision:** a restaurant's event positions come from `tenant_state_read_models.event_sequence`,
  advanced in the same `UPDATE` that already compare-and-sets the revision.
- **Why:** commits of one restaurant are already serialized on that row, so positions are
  assigned in commit order, a later position can never become visible before an earlier one,
  and there is no new contention point. Timestamps are never used for ordering.
- **Alternatives rejected:** a global `BIGSERIAL` (values assigned before commit, so a reader can
  skip a slow transaction's events); a per-branch counter row (adds a second hot row per
  commit and splits restaurant-wide records across streams). Branch consumers read the
  restaurant stream filtered to their branch and restaurant-wide records.
- **Limit:** `INTEGER` positions allow 2,147,483,647 events per restaurant before the column must
  widen (TD-366-SEQUENCE-WIDTH).

### ADR-P2-4: Capture is demand-driven and guarded

- **Decision:** capture is off by default; enrolling the first installation turns it on, revoking
  the last turns it off. The flag lives on the same row, is read in the commit's existing
  revision read, and the commit's insert into `mutation_commits` fails if the flag changed
  between that read and the write.
- **Why:** restaurants that never use hybrid pay nothing (no extra statement, no storage), and no
  commit can slip through without its events once capture is on.
- **Cost:** a sale that races the exact moment of enrollment or revocation gets the existing
  "changed concurrently, retry" response once.

### ADR-P2-5: Installation identity enrolled on existing trusted hardware

- **Decision:** `sync_devices` enrolls an installation on a `hardware_devices` row that is already
  trusted and active. The installation gets its own credential (SHA-256 stored, prefix `ssd1.`),
  separate from the till's browser credential, and is allowed only where the Phase 1 rollout
  policy requests the new `cloud-sync` capability.
- **Why:** reuses device trust, activation, revocation and branch binding instead of a parallel
  device registry, while keeping the sync credential's power narrow (read-only sync API).

### ADR-P2-6: Configuration and non-transaction modules are not evented in Phase 2

- **Decision:** configuration changes are signalled by the existing per-restaurant
  configuration revision, exposed on `GET status`. Procurement, prep, cookbook, period-close and
  integration tables get no events yet.
- **Why:** they are written by many module APIs outside one transaction boundary. Emitting events
  for them from outside their transactions would break the atomicity guarantee; changing every
  writer is a Phase 3 task tied to the projections that need them (TD-366-EVENT-COVERAGE).

### ADR-P2-7: Pull-based delivery with adaptive polling, no new infrastructure

- **Decision:** installations pull pages over HTTPS and acknowledge; the server returns a
  `pollAfterMs` hint (immediate while pages remain, five seconds after activity, backing off to
  five minutes when idle). No push channel, queue, broker or scheduled job per restaurant.
- **Why:** outbound-only from the branch (no inbound ports), no Kafka/Redis/RabbitMQ or paid
  component, and request volume scales with activity.

### ADR-P2-8: Replay re-delivers notifications, never commands

- **Decision:** replay and resync move a consumer's checkpoint. They never call the commit path.
- **Why:** an event is a notification of something already committed, so re-reading it cannot
  repeat a sale, payment, journal, inventory movement or provider call.
