# Hybrid programme Phase 2: cloud event and synchronisation foundation

Owner request: Manuel, 2026-12-19 ("Phase 2 implementation directive"). Pull request:
[#366](https://github.com/Xmanuel01/seramet-connect/pull/366). Branch:
`feature/hybrid-phase-2-cloud-event-foundation`. This document set is the implementation
record. It is not permission to merge, deploy or apply migration 0047.

## Baseline and dependency

| Item            | Verified state (2026-12-19)                                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Phase 1         | `hybrid/01-foundation` (`b9b889a6`, #356) is **not merged** into main and not deployed.                                                                                              |
| Phase 1 review  | Draft PR #365 (`fix/hybrid-01-review`, head `d7877a20`) merges main `ea2630b8` (#359, schema 46) into Phase 1 and adds the corrupt-record reset. All 12 checks green, unmerged.      |
| Phase 2 base    | `d7877a20`. PR #366 targets `fix/hybrid-01-review`, so it can be reviewed now and retargeted after #365 and Phase 1 merge. It must not merge before them.                            |
| Other open work | #364 (add-branch fix, no migration), #363 (menu image notice, no migration), #346 (ship script, review only). No migration number collision: Phase 2 takes 0047 / schema 47.         |
| Production      | Schema 46, 2 active restaurants, 38 transaction commits in the 7 days to 2026-12-19 (read-only sample, [resources](RESOURCES_AND_PERFORMANCE.md)). No hybrid rows, no sync activity. |

### Phase numbering changed

`docs/hybrid/PHASE_1_FOUNDATION.md` planned Phase 2 as the Windows companion (extending
`local-print-bridge`). The owner's directive of 2026-12-19 defines Phase 2 as this **cloud**
event and synchronisation foundation and puts the installer out of scope. This set follows the
directive. The companion packaging, installer and enrollment client move to Phase 3, which
now consumes the API built here; later phases shift accordingly. The Phase 1 document is
left unchanged as the record of that earlier plan; [PHASE_3_REQUIREMENTS.md](PHASE_3_REQUIREMENTS.md)
gives the updated sequence.

## What Phase 2 implements

- **Transactional outbox in the existing commit.** Every authoritative transaction commit
  already runs one SERIALIZABLE batch (`persistState`, `authoritative-transaction-repository.ts`).
  While a restaurant has event capture on, that same batch now also writes one domain event per
  created, changed or removed business record. A failed commit writes no event; a committed one
  always has its events. See [GUARANTEES_AND_RECOVERY.md](GUARANTEES_AND_RECOVERY.md).
- **Ordering without a new lock.** Positions come from a counter on the tenant read-model row
  that every commit already compare-and-sets, so positions follow commit order with no gaps and
  no new contention point.
- **Zero cost when unused.** Capture is off for every existing restaurant. It switches on when
  the first local installation is enrolled and off when the last one is revoked. While off, a
  commit runs exactly the statements it ran before (measured by test).
- **Versioned event contract** for 48 transaction collections ([EVENT_CATALOGUE.md](EVENT_CATALOGUE.md)).
- **Sync API v1** ([SYNC_API.md](SYNC_API.md)): installation enrollment on a trusted device,
  two-phase credential rotation, revocation, incremental pull with bounded pages and adaptive
  polling hints, monotonic acknowledgements, failure backoff and quarantine, replay, resync,
  and a monitor for managers.
- **Device identity and security** ([SECURITY.md](SECURITY.md)) on top of existing hardware
  device trust and the Phase 1 rollout policy (new capability `cloud-sync`).
- **Retention** ([GUARANTEES_AND_RECOVERY.md](GUARANTEES_AND_RECOVERY.md#retention)): hourly,
  bounded, consumer-aware, separate from accounting records.

## What Phase 2 does not implement

Windows installer, local SQLite, offline transaction execution, local network server, offline
kitchen display, migration of existing restaurants, bidirectional conflict resolution, local
command submission (contract only), projection snapshots, and events for writes that do not go
through the authoritative transaction commit (configuration, procurement and other module
tables). Each is listed with its reason in [CERTIFICATION.md](CERTIFICATION.md#known-limitations-and-risks).

## Document set

| #   | Directive item                           | Where                                                                        |
| --- | ---------------------------------------- | ---------------------------------------------------------------------------- |
| 1   | Architecture and implementation overview | this file, [ARCHITECTURE.md](ARCHITECTURE.md)                                |
| 2   | Architecture decision records            | [ARCHITECTURE.md](ARCHITECTURE.md#architecture-decision-records)             |
| 3   | Current and target diagrams              | [ARCHITECTURE.md](ARCHITECTURE.md#diagrams)                                  |
| 4–5 | Event catalogue, schema and versioning   | [EVENT_CATALOGUE.md](EVENT_CATALOGUE.md)                                     |
| 6   | Database schema and migration            | [DATABASE.md](DATABASE.md)                                                   |
| 7   | Sync API specification                   | [SYNC_API.md](SYNC_API.md)                                                   |
| 8   | Device authentication and security model | [SECURITY.md](SECURITY.md)                                                   |
| 9   | Ordering and idempotency guarantees      | [GUARANTEES_AND_RECOVERY.md](GUARANTEES_AND_RECOVERY.md)                     |
| 10  | Replay and recovery procedures           | [GUARANTEES_AND_RECOVERY.md](GUARANTEES_AND_RECOVERY.md#replay-and-recovery) |
| 11  | Resource consumption and performance     | [RESOURCES_AND_PERFORMANCE.md](RESOURCES_AND_PERFORMANCE.md)                 |
| 12  | Event retention policy                   | [GUARANTEES_AND_RECOVERY.md](GUARANTEES_AND_RECOVERY.md#retention)           |
| 13  | Testing and certification report         | [CERTIFICATION.md](CERTIFICATION.md)                                         |
| 14  | Deployment and rollback                  | [DEPLOYMENT_AND_ROLLBACK.md](DEPLOYMENT_AND_ROLLBACK.md)                     |
| 15  | Phase 3 integration requirements         | [PHASE_3_REQUIREMENTS.md](PHASE_3_REQUIREMENTS.md)                           |
| 16  | Known limitations and risks              | [CERTIFICATION.md](CERTIFICATION.md#known-limitations-and-risks)             |
| 17  | Traceability matrix                      | [CERTIFICATION.md](CERTIFICATION.md#traceability-matrix)                     |

## Source map

| Concern                                | File                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Event contract and derivation          | `src/hybrid/domain-events.ts`                                                                                      |
| Protocol rules (cursor, backoff, etc.) | `src/hybrid/sync-protocol.ts`                                                                                      |
| Capture inside the commit              | `src/server/database/authoritative-transaction-repository.ts` (`persistState`, `readEventStream`, `recordChanges`) |
| Sync storage operations                | `src/server/hybrid-sync-store.ts`                                                                                  |
| HTTP API                               | `src/server/hybrid-sync-api.ts`, routed in `src/lib/seramet-api.ts`                                                |
| Rollout capability                     | `src/hybrid/rollout-contract.ts` (`cloud-sync`)                                                                    |
| Hardware revocation hook               | `src/server/pos-auth-service.ts` (`revokeDevice`)                                                                  |
| Retention schedule                     | `src/server/workers.ts` (`scheduleDurableWork`, minute 37)                                                         |
| Migration                              | `migrations/0048_hybrid_cloud_event_foundation.sql` (was 0047)                                                     |
| Tests                                  | `npm run test:hybrid-sync`                                                                                         |
