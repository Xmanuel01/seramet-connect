# Hybrid Phase 4 — bidirectional synchronisation, conflict resolution and reconciliation

Phase 4 lets a till that holds a branch under a **cloud-issued** authority epoch trade offline and
then hand every sale to the cloud, which replays it through the same business rules, refuses
anything it cannot reproduce exactly, holds disputed sales for a person to decide, and compares
the day's money on both sides.

**Status: implemented and tested in this branch; not released, not deployed, not activated.**
It depends on Phase 3 (PR #370, `feature/hybrid-phase-3-local-runtime`, unmerged) and through it
on Phases 1–2 (#365, #366). Nothing here is merged to `main`, applied to the production database
or switched on for any restaurant. See [Known limitations](KNOWN_LIMITATIONS.md) before reading
anything else as "done".

## Documents (directive section 30, items 1–25)

| #   | Item                                         | Document                                                                                                                 |
| --- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 1   | Synchronisation architecture (with diagrams) | [SYNCHRONISATION_ARCHITECTURE.md](SYNCHRONISATION_ARCHITECTURE.md)                                                       |
| 2   | Architecture decision records                | [ARCHITECTURE_DECISIONS.md](ARCHITECTURE_DECISIONS.md)                                                                   |
| 3   | Data ownership matrix                        | [DATA_OWNERSHIP_MATRIX.md](DATA_OWNERSHIP_MATRIX.md)                                                                     |
| 4   | Event ingestion specification                | [EVENT_INGESTION_SPECIFICATION.md](EVENT_INGESTION_SPECIFICATION.md)                                                     |
| 5   | Bidirectional replication specification      | [BIDIRECTIONAL_REPLICATION.md](BIDIRECTIONAL_REPLICATION.md)                                                             |
| 6   | Event ordering model                         | [EVENT_ORDERING.md](EVENT_ORDERING.md)                                                                                   |
| 7   | Idempotency model                            | [IDEMPOTENCY_MODEL.md](IDEMPOTENCY_MODEL.md)                                                                             |
| 8   | Conflict resolution policy                   | [CONFLICT_RESOLUTION_POLICY.md](CONFLICT_RESOLUTION_POLICY.md)                                                           |
| 9   | Transaction authority model                  | [TRANSACTION_AUTHORITY_MODEL.md](TRANSACTION_AUTHORITY_MODEL.md)                                                         |
| 10  | Financial reconciliation architecture        | [FINANCIAL_RECONCILIATION.md](FINANCIAL_RECONCILIATION.md), [DAILY_CLOSING_AND_PERIODS.md](DAILY_CLOSING_AND_PERIODS.md) |
| 11  | Marketplace integration workflow             | [MARKETPLACE_INTEGRATION.md](MARKETPLACE_INTEGRATION.md)                                                                 |
| 12  | Payment verification workflow                | [PAYMENT_VERIFICATION.md](PAYMENT_VERIFICATION.md)                                                                       |
| 13  | Remote management architecture               | [REMOTE_MANAGEMENT.md](REMOTE_MANAGEMENT.md)                                                                             |
| 14  | Snapshot and resynchronisation procedures    | [SNAPSHOT_AND_RESYNC.md](SNAPSHOT_AND_RESYNC.md)                                                                         |
| 15  | Recovery procedures                          | [RECOVERY_PROCEDURES.md](RECOVERY_PROCEDURES.md)                                                                         |
| 16  | Security threat model                        | [SECURITY_THREAT_MODEL.md](SECURITY_THREAT_MODEL.md)                                                                     |
| 17  | Monitoring architecture                      | [MONITORING.md](MONITORING.md)                                                                                           |
| 18  | Resource consumption benchmarks              | [RESOURCE_BENCHMARKS.md](RESOURCE_BENCHMARKS.md)                                                                         |
| 19  | Testing and certification results            | [CERTIFICATION.md](CERTIFICATION.md)                                                                                     |
| 20  | Known limitations                            | [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md)                                                                             |
| 21  | Phase 5 integration requirements             | [PHASE_5_REQUIREMENTS.md](PHASE_5_REQUIREMENTS.md)                                                                       |
| 22  | Rollback procedures                          | [ROLLBACK_AND_ACTIVATION.md](ROLLBACK_AND_ACTIVATION.md)                                                                 |
| 23  | Implementation traceability matrix           | [TRACEABILITY.md](TRACEABILITY.md)                                                                                       |
| 24  | SQLite and PostgreSQL compatibility          | [SQLITE_POSTGRES_COMPATIBILITY.md](SQLITE_POSTGRES_COMPATIBILITY.md)                                                     |
| 25  | Existing cloud-only compatibility report     | [CLOUD_ONLY_COMPATIBILITY.md](CLOUD_ONLY_COMPATIBILITY.md)                                                               |

## Where the code is

| Area             | Files                                                                                                                                                                                                                                                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared contracts | `src/hybrid/ingestion-contract.ts`, `replay-context.ts`, `business-fingerprint.ts`, `data-ownership.ts`, `conflict-policy.ts`, `reconciliation.ts`, `reconciliation-contract.ts`, `record-namespace.ts`                                                                                                              |
| Cloud            | `migrations/0049_hybrid_bidirectional_sync.sql` (was 0048), `src/server/hybrid-ingestion.ts`, `hybrid-authority-store.ts`, `hybrid-operations-store.ts`, `hybrid-sync-api.ts` (new routes), writer guard in `src/server/database/authoritative-transaction-repository.ts`, closing check in `src/lib/seramet-api.ts` |
| Till             | `src/local-runtime/upload-client.ts`, `authority.ts`, `transaction-service.ts`, `sync-client.ts`, `local-schema.ts` (local schema 2), `runtime.ts`, `http-server.ts`, `diagnostics.ts`                                                                                                                               |
| Tests            | `src/local-runtime/local-runtime-bidirectional.integration.test.ts`, `src/hybrid/phase-4-contracts.test.ts`, Phase 4 case in `src/server/hybrid-sync-postgres.test.ts`; `npm run test:hybrid-bidirectional`                                                                                                          |
