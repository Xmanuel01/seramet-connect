# Database schema and migration 0047

File: `migrations/0048_hybrid_cloud_event_foundation.sql` (numbered 0047 until 20 Dec 2026, when `main` took 0047 for `user_staff_metrics`). `CURRENT_SCHEMA_VERSION` becomes 48.
Written in the repository's SQLite dialect and compiled for PostgreSQL by
`postgres-migration-compiler.ts`, like every earlier migration. Additive only: no existing row,
constraint, index or financial record is changed.

## Changes

| Object                                     | Purpose                                                                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `tenant_state_read_models.event_capture`   | `0`/`1`, default `0`. Capture on while the restaurant has an active installation.                                                     |
| `tenant_state_read_models.event_sequence`  | Last assigned event position, default `0`.                                                                                            |
| `domain_events`                            | Event store and outbox. Primary key `(tenant_id, sequence)`; no other index.                                                          |
| trigger `domain_event_no_update`           | Events are immutable. Deletion is allowed for retention only (application code).                                                      |
| `sync_devices`                             | Installation enrollment: credential hash, pending rotation hash, expiry, protocol and app version, checkpoint, last seen, revocation. |
| index `sync_devices_one_active_enrollment` | Partial unique: one active installation per hardware device.                                                                          |
| index `sync_devices_pending_credential`    | Partial unique on the pending rotation hash (lookup during rotation).                                                                 |
| `UNIQUE (credential_hash)`                 | Credential lookup and uniqueness.                                                                                                     |
| `UNIQUE (tenant_id, registration_key)`     | Enrollment idempotency.                                                                                                               |
| `sync_event_failures`                      | Per installation, per event: attempts, backoff, quarantine, resolution.                                                               |
| RLS                                        | Enabled on the three new tables on PostgreSQL (no policies: server role only, as for every other table).                              |

## Why so few indexes

- Every event read is "one restaurant, positions after N, in order": the primary key serves it
  (`WHERE tenant_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`). The branch filter is
  applied to the rows that key range returns.
- No `UNIQUE(id)` on events: ids are random UUIDs used for cross-system reference; identity and
  duplicate detection use the position. One index per event row is the minimum write cost.
- Retention deletes by `(tenant_id, sequence)` ranges and reads `occurred_at` only within those
  ranges.
- `sync_devices` and `sync_event_failures` are tiny (installations per restaurant, failures per
  installation).

## Storage growth

An event row is roughly 600–900 bytes (UUIDs, type names, short payload, two hashes) plus its
key. Rows exist only for restaurants with capture on and only until retention removes them
(default: acknowledged and older than 72 hours, or older than 30 days regardless). Production
on 2026-12-19 had 38 transaction commits in 7 days across 2 restaurants; at a few events per
commit that is on the order of hundreds of rows per week, before retention. Busier restaurants
scale linearly with commits. No accounting record is ever stored only here.

## Compatibility

- Data compatibility: code older than this branch never reads the new columns, its read-model
  upsert leaves them unchanged, and it never writes events, so schema 47 holds nothing it could
  misread. Production's schema gate is exact (`assertCurrentSchema`), so an older Worker still
  refuses to serve against 47 and a newer one against 46; migration and Worker deploy are one
  release, in the order given in [DEPLOYMENT_AND_ROLLBACK.md](DEPLOYMENT_AND_ROLLBACK.md).
- New application code against schema 46: refused by the existing schema gate before any
  request is served (`CURRENT_SCHEMA_VERSION` 47).
- `INTEGER` columns match the existing revision columns; widening positions is tracked as
  TD-366-SEQUENCE-WIDTH and needs no data change while a restaurant is below 2^31 events.
- Rolling back the application does not require rolling back the schema; see
  [DEPLOYMENT_AND_ROLLBACK.md](DEPLOYMENT_AND_ROLLBACK.md).
