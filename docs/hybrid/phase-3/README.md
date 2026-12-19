# Hybrid programme Phase 3: local runtime, embedded database and offline transaction engine

Owner request: Manuel, 2026-12-19 ("Phase 3 implementation directive"). Pull request: PR #PNNN.
Branch: `feature/hybrid-phase-3-local-runtime`. This document set is the implementation record.
It is not permission to merge, deploy, apply migrations to the live database or switch any
restaurant to hybrid operation.

## Baseline and dependency (verified 2026-12-19)

| Item       | State                                                                                                                                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| main       | `ea2630b8`, schema 46. No hybrid code is merged.                                                                                                                                                      |
| Phase 1    | `hybrid/01-foundation` (`b9b889a6`) plus review PR #365 (`fix/hybrid-01-review`, `d7877a20`). Both unmerged.                                                                                          |
| Phase 2    | PR #366 (`feature/hybrid-phase-2-cloud-event-foundation`, `a5938c5a`), unmerged; adds migration 0047 (schema 47).                                                                                     |
| Phase 3    | This branch, cut from `a5938c5a`. The PR targets the Phase 2 branch and must merge only after #365, Phase 1 and #366. **No new cloud migration**: CURRENT_SCHEMA_VERSION stays 47.                    |
| Other PRs  | #364 (add-branch in onboarding), #363 (menu images) and #368 (mobile experience, opened 2026-12-19 09:26 UTC) change none of the files this branch changes and add no migration. #346 is review only. |
| Production | Read-only facts in [Phase 2 resources](../phase-2/RESOURCES_AND_PERFORMANCE.md). Nothing in production was read or changed for Phase 3.                                                               |

## What Phase 3 implements

- **A standalone local runtime** (`src/local-runtime/`, packaged to one 1.1 MiB ES module run by
  Node.js 22.16+ x64; [ADR](ADR-001-LOCAL-RUNTIME.md)). It runs as a background service
  independent of any browser, holds a single-instance lock, and has clean start-up, shutdown,
  crash recovery, health and diagnostics ([Windows service](WINDOWS_SERVICE.md)).
- **An embedded SQLite database** (Node's built-in `node:sqlite`, no native add-on) in WAL mode
  with `synchronous=FULL`, foreign keys, busy timeout, cached prepared statements, versioned
  migrations (the repository's own 47 cloud migrations plus a local infrastructure schema),
  integrity checks at start-up and on demand, corruption detection, and encrypted verified
  backups with a safe restore ([database](LOCAL_DATABASE.md), [backup](BACKUP_AND_RECOVERY.md)).
- **The cloud's own transaction engine, unchanged, on the local database.** The local
  transaction service calls `D1AuthoritativeTransactionRepository.commitMutation` and
  `applyServerMutation`, the same code the cloud runs, so prices, taxes, bills, payments,
  receipts, stock movements, kitchen obligations and ledger postings are computed by one
  implementation ([shared logic](SHARED_LOGIC.md)). A parity test runs the same commands in the
  cloud and on the till and compares the money.
- **Atomic local commits**: business records, inventory, financial postings, Phase 2 domain
  events, the idempotency record, the held upload row, owned-record markers, document records
  and kitchen print obligations commit in one SQLite transaction, acknowledged only after it is
  durable ([lifecycle](TRANSACTION_LIFECYCLE.md)).
- **Offline operations** for dine-in, takeaway and own delivery: create, hold, restore, modify,
  send to kitchen, bill, split, cash settlement with change, cancel (with a recent online
  confirmation), rider assignment and collection, wastage and breakage. Non-cash tenders are
  recorded as unverified references and never settle a bill offline
  ([offline operations](OFFLINE_OPERATIONS.md)).
- **Offline PIN sign-in** using the cloud's PBKDF2 verifiers, keyed session hashes, per-person
  and per-installation throttling, an offline authorisation period and online confirmation for
  sensitive steps ([offline authentication](OFFLINE_AUTHENTICATION.md)).
- **A loopback-only, versioned local API** with origin and host checks (DNS-rebinding defence),
  JSON-only writes, bearer sessions, idempotency keys and an event stream for screens
  ([local API](LOCAL_API.md)).
- **Single-authority model with epochs and fencing**: SHADOW by default, LOCAL_AUTHORITY only by
  an explicit manager grant, refused for any installation configured as production; every
  commit re-checks the epoch inside its own transaction ([authority](TRANSACTION_AUTHORITY.md)).
- **Phase 2 sync client and bootstrap**: device-authenticated, resumable branch bootstrap over
  new snapshot endpoints, incremental event pull with payload-hash checks, de-duplication,
  durable checkpoints, acknowledgement only after durable application, adaptive polling and
  backoff. Local commits are queued durably and **held**: nothing is uploaded
  ([sync client](SYNC_CLIENT.md)).
- **Local printing** on the print bridge's ESC/POS renderers and transports with a durable
  queue, de-duplication, retries for failures known to be safe, and UNCERTAIN for anything that
  may have printed ([printing](PRINTING.md)).
- **Execution routing rules** for the POS (cloud-only, hybrid connected, hybrid disconnected,
  recovery) as a tested pure module; **not yet wired into the screens** ([routing](FRONTEND_ROUTING.md)).

## What Phase 3 does not implement

Upload of local transactions to the cloud, conflict resolution, active-active operation,
LAN/multi-till access, migration of any existing restaurant, the final signed installer and
automatic updates, fiscal (eTIMS) submission, M-Pesa or card confirmation offline, day close and
period close offline, procurement offline, and the POS screens switching to the local API. Each is
in [certification: known limitations](CERTIFICATION.md#known-limitations) and
[Phase 4 requirements](PHASE_4_REQUIREMENTS.md).

## Document set

| #   | Directive item                   | Document                                                                                             |
| --- | -------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 1   | Architecture overview            | [APPLICATION_ARCHITECTURE.md](APPLICATION_ARCHITECTURE.md)                                           |
| 2   | Runtime technology ADR           | [ADR-001-LOCAL-RUNTIME.md](ADR-001-LOCAL-RUNTIME.md)                                                 |
| 3   | Local application architecture   | [APPLICATION_ARCHITECTURE.md](APPLICATION_ARCHITECTURE.md#modules)                                   |
| 4   | Local database schema            | [LOCAL_DATABASE.md](LOCAL_DATABASE.md)                                                               |
| 5   | Local API specification          | [LOCAL_API.md](LOCAL_API.md)                                                                         |
| 6   | Shared business logic            | [SHARED_LOGIC.md](SHARED_LOGIC.md)                                                                   |
| 7   | Transaction lifecycle            | [TRANSACTION_LIFECYCLE.md](TRANSACTION_LIFECYCLE.md), [OFFLINE_OPERATIONS.md](OFFLINE_OPERATIONS.md) |
| 8   | Offline authentication           | [OFFLINE_AUTHENTICATION.md](OFFLINE_AUTHENTICATION.md)                                               |
| 9   | Authority model                  | [TRANSACTION_AUTHORITY.md](TRANSACTION_AUTHORITY.md)                                                 |
| 10  | Synchronisation client           | [SYNC_CLIENT.md](SYNC_CLIENT.md)                                                                     |
| 11  | Printing                         | [PRINTING.md](PRINTING.md)                                                                           |
| 12  | Backup and restore               | [BACKUP_AND_RECOVERY.md](BACKUP_AND_RECOVERY.md)                                                     |
| 13  | Windows service                  | [WINDOWS_SERVICE.md](WINDOWS_SERVICE.md)                                                             |
| 14  | Threat model                     | [SECURITY.md](SECURITY.md)                                                                           |
| 15  | Resource benchmarks              | [RESOURCE_BENCHMARKS.md](RESOURCE_BENCHMARKS.md)                                                     |
| 16  | Testing and certification report | [CERTIFICATION.md](CERTIFICATION.md)                                                                 |
| 17  | Known limitations                | [CERTIFICATION.md](CERTIFICATION.md#known-limitations)                                               |
| 18  | Phase 4 requirements             | [PHASE_4_REQUIREMENTS.md](PHASE_4_REQUIREMENTS.md)                                                   |
| 19  | Rollback and recovery            | [DEPLOYMENT_AND_ROLLBACK.md](DEPLOYMENT_AND_ROLLBACK.md)                                             |
| 20  | Traceability matrix              | [TRACEABILITY.md](TRACEABILITY.md)                                                                   |
| -   | Frontend routing, diagnostics    | [FRONTEND_ROUTING.md](FRONTEND_ROUTING.md), [DIAGNOSTICS.md](DIAGNOSTICS.md)                         |
