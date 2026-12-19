# Local database

## Engine and settings

SQLite through Node's built-in `node:sqlite` (`src/local-runtime/database.ts`), one file
`seramet.db` in the protected data directory (`%ProgramData%\Seramet\Runtime\data` on Windows,
ACL limited to SYSTEM, Administrators and the service account; see [Windows service](WINDOWS_SERVICE.md)).
It is opened only by the runtime process; no network listener exposes it.

| Setting              | Value             | Why                                                                                                                                                                      |
| -------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `journal_mode`       | WAL               | Readers do not block the writer; crash-safe.                                                                                                                             |
| `synchronous`        | FULL              | A commit is acknowledged only after its WAL frames are synced. NORMAL would be faster but can lose the last commits on power loss, which is not acceptable for money.    |
| `foreign_keys`       | ON                | Off only inside bootstrap and configuration refresh pages, which load branch-scoped rows that can reference out-of-scope rows; violations are then reported, not hidden. |
| `busy_timeout`       | 5,000 ms (config) | Bounded wait if a tool holds the file.                                                                                                                                   |
| `wal_autocheckpoint` | 1,000 pages       | Bounded WAL growth; a full checkpoint runs at shutdown.                                                                                                                  |
| `journal_size_limit` | 16 MiB            | WAL file truncated after checkpoints.                                                                                                                                    |
| `trusted_schema`     | OFF               | No functions run from schema definitions.                                                                                                                                |
| `cache_size`         | 8 MiB             | Bounded memory.                                                                                                                                                          |
| Writes               | `BEGIN IMMEDIATE` | The write lock is taken up front; nested calls join the outer transaction.                                                                                               |
| Prepared statements  | LRU cache (256)   | Each distinct statement is compiled once.                                                                                                                                |

## Two versioned schemas

1. **The cloud schema, unchanged.** The runtime applies the repository's own SQLite-dialect
   migrations (`migrations/0001…0047`, the same files the test suite uses), recorded in
   `schema_migrations`. The authoritative transaction repository therefore runs on the same
   tables as in the cloud: `authoritative_records`, `mutation_commits`, `tenant_state_read_models`,
   `domain_events`, `audit_events`, ledger, inventory and configuration tables. A database whose
   cloud schema is newer than the runtime is refused (`SchemaCompatibilityError`); after
   migration the version must equal `CURRENT_SCHEMA_VERSION` (47) or start-up fails.
2. **The local infrastructure schema** (`src/local-runtime/local-schema.ts`, version 1, table
   `local_schema_migrations`). Each version runs in one transaction; an interrupted migration
   leaves the previous version (tested).

### Local infrastructure tables

| Table                                        | Purpose                                                                                                                             | Retention                                      |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `local_installation`                         | Tenant, branch, device, record namespace, cloud URL, state (BOOTSTRAPPING, READY, SUSPENDED), bootstrap head                        | Single row                                     |
| `local_bootstrap_progress`                   | Resumable bootstrap cursor per table and for the working set                                                                        | Until re-bootstrap                             |
| `local_sync_state`                           | Inbound checkpoint, cloud head, configuration revision, backoff state                                                               | Single row                                     |
| `local_inbound_events`                       | One row per received event: de-duplication, outcome (APPLIED, ALREADY_CURRENT, DEFERRED_LOCAL_AUTHORITY, NOT_VISIBLE, UNKNOWN_TYPE) | Kept; no pruning yet (TD-PNNN-LOCAL-RETENTION) |
| `local_authority`, `local_authority_history` | Current mode, epoch and fencing token; every change with actor and reason                                                           | History kept                                   |
| `local_outbound_commands`                    | The durable upload queue: one row per local commit with epoch, token, payload hash, revision span, event span; status HELD          | Kept until Phase 4 uploads and confirms        |
| `local_owned_records`                        | Records created by this installation; only these may be changed locally                                                             | Kept                                           |
| `local_sessions`, `local_login_throttle`     | Keyed session hashes; PIN failure counters and locks                                                                                | Sessions deleted 7 days after expiry           |
| `local_staff_authorisation`                  | When each person's access was last confirmed by the cloud                                                                           | Replaced on refresh                            |
| `local_audit_log`                            | Sign-ins, authority changes, refusals, restores, print reviews                                                                      | Kept                                           |
| `local_payment_references`                   | Offline M-Pesa/card references, MANUALLY_RECORDED_UNVERIFIED, unique per (method, normalised reference)                             | Kept                                           |
| `local_documents`                            | Orders, bills, receipts issued locally with `fiscal_status` NOT_SUBMITTED                                                           | Kept                                           |
| `local_print_jobs`                           | Durable print queue with de-duplication key and status                                                                              | Kept                                           |
| `local_backups`, `local_restore_fence`       | Backup catalogue; the last restore and its high-water mark                                                                          | Kept                                           |
| `local_recovery_log`                         | Stale locks, interrupted print jobs, restores                                                                                       | Kept                                           |

## What data is held locally

Only what the enrolled branch needs, defined by the snapshot contract
(`src/hybrid/snapshot-contract.ts`): the tenant row, brand, **this** branch, its warehouses,
inventory items and the branch's stock balances,
departments, stations, service areas and tables, accounts and account mappings, payment
methods, order channels, hardware devices and print routes, document identities and templates,
roles and permissions, the branch's staff (without email or phone) with their PIN verifiers and
role and branch links, POS security policies, tax and service rules, menu items and branch
settings; and the branch's current working set of transaction records (open orders, bills,
drawers, kitchen obligations, stock positions and recipes and the like). Other branches' staff and records are never
downloaded (tested). Provider secrets are redacted to NULL.

Master data the directive lists that has no table in today's schema (operating hours as a
separate table, modifiers as their own records) is carried inside the existing menu and branch
payloads; nothing new was invented.

## Integrity, corruption and maintenance

- Start-up runs `quick_check` and `foreign_key_check`. A failed `quick_check` stops start-up with
  `DatabaseCorruptionError` and the runtime refuses to serve (tested with a damaged file).
  Foreign-key gaps from branch-scoped downloads are reported in diagnostics, not fatal.
- `seramet-runtime integrity-check` runs the full `integrity_check`.
- Shutdown runs a WAL checkpoint (TRUNCATE).
- Free disk space below 256 MiB (configurable) refuses new commands with
  `INSUFFICIENT_DISK_SPACE` (tested).
- Backups are SQLite online-backup images, checked with `integrity_check` before they count
  ([backup](BACKUP_AND_RECOVERY.md)).

## Measured size

Freshly migrated database file 3.96 MB (plus its WAL before the first checkpoint); after bootstrapping the test branch 5.2 MiB; after 300
further orders 8.7 MiB including WAL ([benchmarks](RESOURCE_BENCHMARKS.md)).
