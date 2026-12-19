# Testing, certification, limitations and traceability

## Local evidence (2026-12-19, cloud workspace, `npm ci` from package-lock with owner approval)

| Check                                                               | Result                                                                                                                                                     |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck`                                                 | passed                                                                                                                                                     |
| `npm run lint` (whole repository)                                   | 0 errors; 19 existing React fast-refresh warnings, none in changed files                                                                                   |
| Full Vitest (`npm test`)                                            | 243 files / 2,382 tests passed                                                                                                                             |
| New Phase 2 suites (`npm run test:hybrid-sync`)                     | 4 files / 31 tests passed (event contract 7, protocol rules 7, API on SQLite 16, production adapter on compiled PostgreSQL 1)                              |
| Phase 1 suites (`npm run test:hybrid-foundation`)                   | passed                                                                                                                                                     |
| `npm run test:concurrency`                                          | 23 passed (123 filtered by the suite)                                                                                                                      |
| `npm run test:offline`                                              | 15 passed (49 filtered by the suite)                                                                                                                       |
| `npm run build`, `npm run audit:bundle`, `verify-cloudflare-events` | passed                                                                                                                                                     |
| `scripts/verify-certification-contract.mjs`                         | passed (new API module classified `NOT_VERIFIED` for deployed HTTP, as every module is)                                                                    |
| Migration on real PostgreSQL 16 (CI `postgres-crm` job, first push) | 0001–0047 applied, including 0047's trigger; the job then failed only on the hard-coded count of 46 in `verify-crm-postgres.mjs`, updated to 47 in this PR |
| Browser (Playwright) suites                                         | not run here (no Chromium in this workspace); CI runs `two-terminal` and pilot browser jobs                                                                |

GitHub Actions results for the exact PR head are linked from the PR. Nothing here was run against
staging or production, and no production data was written.

## What the tests prove

| Area                  | Tests                                                                                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Event contract        | Every persisted collection has a contract and no orphan contract exists; derivation kinds, versions, hashes; no record contents copied; unknown type fails closed; tampered stored event refused.                                     |
| Atomicity             | Events and records commit together; a commit racing a capture change is refused with nothing written, then succeeds on retry.                                                                                                         |
| Ordering              | Contiguous positions from 1 across commits; all events of a commit share its revision; PostgreSQL adapter produces the same.                                                                                                          |
| Idempotency           | Retried command adds no events; reused key with a different request refused with no event; registration retry and key reuse rules.                                                                                                    |
| Zero cost when unused | No events, no capture, and exactly the same statement count per commit with capture off; exactly one more with capture on.                                                                                                            |
| Sync API              | Bounded pages, `hasMore`, `nextCursor`, adaptive poll hints, monotonic ack, cursor ahead, invalid and oversized parameters, status.                                                                                                   |
| Failures              | Backoff with future retry time, quarantine at the fifth attempt, retention held until resolved.                                                                                                                                       |
| Replay and recovery   | Replay re-serves retained events with `mutation_commits` and restaurant state unchanged, audited; pruned history gives `410`; resync.                                                                                                 |
| Retention             | Acknowledged-and-old removed; unacknowledged kept until maximum age; quarantine holds; PostgreSQL delete path.                                                                                                                        |
| Security              | Cross-restaurant and cross-branch isolation, other restaurant's device, missing/unknown/cookie credentials, permission and auth level, rollout off, revocation (manager and hardware), expiry, two-phase rotation, integrity failure. |
| Monitoring            | Lag, oldest unacknowledged time, branch-scoped visibility, permission.                                                                                                                                                                |
| Rollout               | `cloud-sync` effective only when requested; every local execution capability still not effective; mode stays `cloud`.                                                                                                                 |

## Not tested or not verified

- Real multi-process concurrency on real PostgreSQL with Hyperdrive (tests use SQLite and in-process
  PGlite; the existing `pos-concurrency` and `two-terminal` CI jobs cover the commit path).
- PostgreSQL runtime role with RLS on the new tables (TD-356-pg-runtime-role applies).
- Deployed HTTP acceptance, Worker CPU in Cloudflare, Hyperdrive counts with a real installation,
  multi-restaurant load (TD-366-SYNC-BUDGET).
- Browser end-to-end flows for dine-in, takeaway, delivery, marketplace, M-Pesa and day close:
  Phase 2 changes no browser code; the existing journey and pilot suites remain the evidence.
- A real installation client (Phase 3).

## Known limitations and risks

| ID                          | Limitation / risk                                                                                                                                                                                                                                | Severity | Next step                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | ---------------------------------------------------------------------------------- |
| TD-366-EVENT-COVERAGE       | Configuration, procurement (requisitions, supplier invoices/returns/settlements), prep/cookbook, period close and integration acknowledgements are not evented (written outside the transaction commit). Configuration is signalled by revision. | Medium   | Phase 3, per projection need ([PHASE_3_REQUIREMENTS.md](PHASE_3_REQUIREMENTS.md)). |
| TD-366-SYNC-BUDGET          | Each enrolled installation adds roughly 870 statements a day when idle (derived); not measured with a real client.                                                                                                                               | Medium   | Measure in pilot; consider caching authentication per Worker isolate.              |
| TD-366-SEQUENCE-WIDTH       | Positions are `INTEGER` (2^31 per restaurant), matching existing revision columns.                                                                                                                                                               | Low      | Widen before any restaurant approaches 1 billion events.                           |
| KI-366-CAPTURE-RACE-409     | A sale that commits at the exact moment of enrollment or revocation gets one "changed concurrently, retry".                                                                                                                                      | Low      | Accepted; existing clients retry conflicts.                                        |
| KI-366-FAIL-CLOSED-CONTRACT | With capture on, a new transaction collection added without a catalogue entry fails commits (by design) — the catalogue test prevents shipping that.                                                                                             | Low      | Keep the catalogue test mandatory.                                                 |
| PRR-366-MIGRATION-0047      | Migration 0047 and schema 47 need the owner's release (after #365 and Phase 1).                                                                                                                                                                  | Gate     | [DEPLOYMENT_AND_ROLLBACK.md](DEPLOYMENT_AND_ROLLBACK.md).                          |
| Phase numbering             | Phase 1 document still describes the earlier plan.                                                                                                                                                                                               | Info     | Documented in [README.md](README.md#phase-numbering-changed).                      |

## Traceability matrix

| Directive section                  | Status                                                    | Evidence                                                                                             |
| ---------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 3 Investigation, baseline, branch  | Done                                                      | [README.md](README.md), [ARCHITECTURE.md](ARCHITECTURE.md), production sample                        |
| 4 Transactional outbox             | Done                                                      | `persistState`, `domain_events`; atomicity tests                                                     |
| 5 Domain event architecture        | Partial                                                   | 48 collections covered; uncovered modules listed in [EVENT_CATALOGUE.md](EVENT_CATALOGUE.md)         |
| 6 Database                         | Done                                                      | Migration 0047, [DATABASE.md](DATABASE.md)                                                           |
| 7 Sequencing and ordering          | Done                                                      | ADR-P2-3, ordering tests                                                                             |
| 8 Idempotency                      | Done (reused + extended)                                  | Existing `mutation_commits`; new duplicate-event, ack and registration tests                         |
| 9 Sync API                         | Done (pull side); submission contract only                | [SYNC_API.md](SYNC_API.md)                                                                           |
| 10 Device identity and security    | Done                                                      | [SECURITY.md](SECURITY.md), security tests                                                           |
| 11 Replay and recovery             | Done (snapshot download is Phase 3)                       | [GUARANTEES_AND_RECOVERY.md](GUARANTEES_AND_RECOVERY.md)                                             |
| 12 Resource optimisation           | Done for new paths; not re-measured live                  | [RESOURCES_AND_PERFORMANCE.md](RESOURCES_AND_PERFORMANCE.md)                                         |
| 13 Retention                       | Done                                                      | `pruneSyncEventHistory`, retention tests                                                             |
| 14 Observability                   | Done (monitor endpoint, structured logs); no dashboard UI | `GET monitor`, `logSync`                                                                             |
| 15 Feature flags and compatibility | Done                                                      | `cloud-sync` capability, capture off by default, zero-statement test                                 |
| 16 Testing                         | Partial                                                   | Unit, integration, failure, security, performance on adapter; no deployed, browser or live load runs |
| 17 Scope boundaries                | Respected                                                 | No installer, local DB, offline writes or UI                                                         |
| 18 Documentation                   | Done                                                      | This directory                                                                                       |
| 19 GitHub workflow                 | Done                                                      | Branch, PR #366 (draft, base `fix/hybrid-01-review`)                                                 |
| 20 Definition of done              | Not yet                                                   | Waits on CI for the exact head, owner review, Phase 1 merge and the items above marked partial       |

## Readiness assessment

Weighted by the directive's definition of done, using only the evidence above:

| Area (weight)                                 | Score     | Basis                                                                               |
| --------------------------------------------- | --------- | ----------------------------------------------------------------------------------- |
| Event foundation and atomicity (25%)          | 90%       | Implemented and tested on SQLite and the PostgreSQL adapter; not on live Hyperdrive |
| Ordering and idempotency (15%)                | 90%       | Implemented and tested; real concurrent PostgreSQL relies on existing commit tests  |
| Sync API, identity, recovery, retention (25%) | 85%       | Implemented and tested in-process; no real client; snapshot is Phase 3              |
| Event coverage of business operations (10%)   | 60%       | Transaction-state operations covered; listed modules not                            |
| Resource measurement (10%)                    | 60%       | Statement counts exact; latencies in-process only; no live comparison               |
| Compatibility, docs, release readiness (15%)  | 75%       | Additive, dormant, documented; depends on unmerged Phase 1 and owner release        |
| **Weighted total**                            | **≈ 80%** | Implemented and tested at the code level; not production-verified                   |

Distinction: **implemented and tested** — everything in "What the tests prove". **Production
verified** — nothing (not deployed). **Proposed** — Phase 3 items and local command submission.
