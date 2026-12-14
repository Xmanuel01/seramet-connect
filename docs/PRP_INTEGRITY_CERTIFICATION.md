# PRP Integrity Certification

Date: 2026-12-13. Owner: integrity lane; merge, promotion, live identity and recovery remain with the coordinator. Tracking: [#289](https://github.com/Xmanuel01/seramet-connect/issues/289). Dedicated draft PR for review against `fix/prp-0a-0c-stabilisation`. No merge, deployment, remote database mutation, production synthetic transaction, staging use, paid resource or release-gate change was performed by this lane.

## Candidate And Scope

- Worktree: `C:/Users/USER/Desktop/seramet-prp-integrity`; branch: `fix/prp-integrity-certification`.
- Requested source: `origin/fix/prp-0a-0c-stabilisation`, resolved to `c72947e767ad89f80851e12f50cf5d96321a64a8`.
- Read `AGENTS.md`, `CLAUDE.md`, and all six registers with `git show origin/docs/engineering-debt-register-20261213:<path>` at `93338b6e7ea77b060fe9bb7da016f8c7f4e616c3`. The baseline worktree does not contain the two agent instruction files. This document is the explicitly assigned concurrent-work handoff; the six coordinator-owned registers are untouched.
- Read Release 5B `docs/UNIFIED_DAILY_CLOSING.md`, existing closing engine/repository/report/browser tests, transaction/offline/financial tests, PostgreSQL verifiers, certification evidence scripts, and the 15-minute browser soak. Closing was not duplicated or redesigned. Marketplace files, migrations, workflows, package manifests and release gates are unchanged.
- New behavior is limited to offline replay identity validation and failure for missing prerequisites in legacy cash recording. No persisted schema or request-hash format changes.

## Local Evidence

Node `v22.16.0`; isolated in-memory SQLite fixtures. Dependencies installed once with `npm ci --ignore-scripts --no-audit --no-fund` before the disk-pressure advisory; completed successfully. No additional dependency/browser/database installation. Approximately 4.9 GB free was observed after installation. Test workers are limited to one and reports are small, ignored artifacts under `.seramet/prp-integrity/`.

| Check                               | Current evidence                                         | Scope / limitation                                                                                                                                                  |
| ----------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Offline identity red regression     | 10 new cases failed on original replay logic             | Altered payload in four stored statuses; six original-identity fields; deliberately filtered run, not an all-tests pass                                             |
| Cash prerequisites red regression   | 2 new cases returned HTTP 200/accepted without a payment | Required permission explicitly granted; missing invoice and missing enabled cash method                                                                             |
| Foundation after replay fix         | 59 passed, 0 failed/skipped                              | Before the two additional cash regression cases; `.seramet/prp-integrity/offline-foundation.json`                                                                   |
| Runner contract tests               | 5 passed, 0 failed/skipped                               | `node --test scripts/verify-prp-integrity.test.mjs`                                                                                                                 |
| Typecheck                           | Exit 0                                                   | `node node_modules/typescript/bin/tsc --noEmit`                                                                                                                     |
| Focused lint                        | Exit 0                                                   | Both production files, foundation test, runner and runner contract tests                                                                                            |
| Final focused run                   | 44 passed, 0 failed, 46 excluded by name filter          | 15 offline including all 12 new cases, 24 daily closing, 5 financial lifecycle. `.seramet/prp-integrity/focused.json`. Earlier foundation run overlaps; do not sum. |
| 31-suite one-pass validation        | Incomplete; no pass claimed                              | Host resets interrupted attempts starting at 08:44:51 and 09:00:41 UTC. Both left RUNNING summaries without completed reports. Broader coverage deferred to CI.     |
| Embedded PostgreSQL compatibility   | Not run; deferred to CI                                  | PGlite is not a multi-connection PostgreSQL server                                                                                                                  |
| Native PostgreSQL 16 concurrency    | Not run                                                  | Existing fixed loopback port is occupied; see PRR-289-integrity-postgres                                                                                            |
| Browser/build/full repository gates | Not run by this lane                                     | Coordinator owns aggregate candidate validation; disk pressure and no browser install                                                                               |
| Actual 14-hour runtime endurance    | NOT RUN / NOT CERTIFIED                                  | No 14-hour process started; one-pass tests are not endurance                                                                                                        |

The runner records base commit, dirty flag, SHA-256 of the actual tracked/untracked source/configuration files, Node version, wall timestamps, monotonic elapsed duration, file/assertion counts and per-cycle evidence. It rejects changed source during a run. Initial tested code fingerprint: `07ed360327fb04d17d5048996edbd5a213537e3e21fcbb34387acaf6898852e3`; this describes the implementation worktree, not a claim that the unmodified baseline contains these fixes. The containing commit identifies the handoff candidate; the final response supplies its exact SHA.

## PRR-289-integrity-cash-noop

- Date/module: 2026-12-13; legacy cash command / offline financial collection.
- Severity/priority/status: P0 data-integrity blocker; bounded correction implemented, focused regressions passed; broader CI pending; not merged/deployed.
- Inspected source: baseline `c72947e767ad89f80851e12f50cf5d96321a64a8`; `src/lib/transaction-engine.ts:3247`, specifically missing-invoice/method returns at 3253/3258. Regression: `src/server/pass-5-production-foundation.test.ts:1392`.
- Observed versus expected: an authorized `recordCashPayment` with a missing invoice or no enabled cash method returned unchanged state. The repository committed a revision and offline sync acknowledged accepted/SYNCED despite recording no cash payment. Expected: reject the command and retain recoverable failure evidence, with no financial/revision mutation.
- Reproduction/attempt: created disposable authenticated tenant/device fixtures, granted `payments.record`, submitted the command through the real offline API with each missing prerequisite. Both cases returned HTTP 200/accepted before the fix. Initial test setup lacked that permission and was corrected before the decisive reproduction.
- Impact/classification: financial validation defect, not configurable business policy; a client could discard an acknowledged cash command whose collection was never recorded. No production occurrence or monetary loss has been established.
- Remediation: replace only the two silent returns with errors. Preserve existing method selection, amount handling, ledger, receipt and closing implementation.
- Acceptance evidence: both API regressions rejected, left state/revision unchanged, and stored FAILED rather than SYNCED. Existing legitimate cash/order paths remain included in the broader suite for CI.
- Exact blocker/next action: coordinator reviews the dedicated draft PR and runs exact integrated-candidate checks before any promotion.
- Prerequisite/owner/issue: existing isolated test dependencies; integrity lane implements; coordinator controls merge/release; #289. No infrastructure change needed.
- Residual: previously acknowledged missing collections cannot be repaired by blindly replaying live commands; any actual affected data requires separately authorized reconciliation.

## PRR-289-integrity-offline-replay

- Date/module: 2026-12-13; `src/server/offline-sync-api.ts`.
- Severity/priority/status: P1 replay-integrity blocker; bounded correction implemented, focused regressions passed; broader CI pending; not merged/deployed.
- Inspected source: baseline `c72947e767ad89f80851e12f50cf5d96321a64a8`; stored-command read/cached responses near lines 142-166. Candidate checks at 146/153 and `commandIdentity` at 234. Regressions at foundation-test lines 1296/1352.
- Observed versus expected: cached SYNCED commands returned success without verifying the payload or immutable command ownership; cached conflicts also bypassed identity validation. Altered retries against SYNCING/FAILED records could overwrite original processing evidence after repository hash rejection. Expected: reject mismatched command identity before any cached response or original-record status update.
- Reproduction/attempt: ten failing cases across SYNCED, SYNCING, FAILED, CONFLICT and original ID/branch/device/actor/action/sequence. Same-key, same-command replay already has a positive regression and remains covered. Identity fixture variations deliberately model an existing differently owned record; no live credentials/data were used.
- Impact/classification: technical idempotency invariant; false acknowledgement can cause local command removal without the requested sale being applied. This is not evidence of a duplicate charge.
- Remediation: compare the stored immutable command envelope and payload before replay; return existing DUPLICATE/409 on mismatch outside the status-update catch. Retry status, correlation and local print-completion metadata remain mutable. Existing repository request hashes and legitimate replay behavior remain unchanged.
- Acceptance evidence: all ten cases reject with 409/DUPLICATE, preserve original row/state, and retain one mutation; all 59 foundation cases passed after this fix. Broader candidate validation remains with CI.
- Exact blocker/next action: integrated-candidate CI and native PostgreSQL checks; no automatic production reconciliation.
- Prerequisite/owner/issue: no schema change; integrity lane implements, coordinator merges; #289.
- Residual: this is not an exhaustive proof of every offline crash/interleaving. Original payload serialization is intentionally consistent with existing JSON request-hash semantics; canonical JSON redesign is out of scope.

## PRR-289-integrity-closing

- Date/module: 2026-12-13; Release 5B daily closing, financial projections and reporting.
- Severity/priority/status: P1 certification coverage; existing implementation retained, 24 closing engine and 5 financial lifecycle tests passed, operational acceptance incomplete. No new closing defect established by this inspection.
- Inspected source: baseline above; `src/payments/daily-closing.test.ts:152`, `src/payments/daily-closing-repository.test.ts:419`, `src/lib/financial-lifecycle.test.ts:24`, `src/finance/financial-ledger-service.test.ts:188`, `tests/e2e/daily-closing.spec.ts:8`, `docs/UNIFIED_DAILY_CLOSING.md`.
- Current evidence/attempt: inspected supervisor and multi-shift paths, complete currency counts, variance permissions/reasons, immutable revisions, unapplied receipts/receivables, pending-refund/payment/journal blockers, overnight business dates/DST, duplicate and changed keys, CAS one-winner races, SQL-failure rollback, outbox atomicity, revoked-recipient and uncertain-email handling. Reused the existing tests in the runner.
- Impact: a local engine pass alone cannot establish production accounting totals, physical cash handling, provider delivery or real multi-terminal behavior.
- Remediation/decision: do not redesign or create a second close. Retain existing canonical close, drawer authority, financial projection, mutation CAS and durable notification boundary.
- Exact blockers: native PostgreSQL proof for this candidate, browser cancellation/confirmation/PDF/mobile test not rerun here, protected email delivery not tested. Existing documented limitations remain: historical/provider economic component coverage and full multilingual PDF fonts.
- Next action/prerequisites: run existing native PostgreSQL/browser suites on the integrated candidate with disposable fixtures; separately authorize provider acceptance. Owner: coordinator and relevant operational/provider owners; #289.
- Acceptance evidence required: exact-candidate combined drawer/day/notification rollback and race evidence; permissioned immutable snapshot/PDF download; no stale report send; real email acceptance distinguished from inbox delivery. No production synthetic financial mutations.

## PRR-289-integrity-postgres

- Date/module: 2026-12-13; native PostgreSQL transaction/concurrency certification.
- Severity/priority/status: P0 readiness evidence gap; blocked locally, not a newly demonstrated database defect.
- Inspected source: baseline above; `scripts/verify-pos-postgres.ts:19`, closing failure/race at 254/284/428; `scripts/verify-finance-postgres.ts:13` and approval race at 243; `scripts/verify-phase3-financial-postgres.ts:12`.
- Attempt/current evidence: inspected existing independently connected POS races, duplicate/reused keys, invoice/cash persistence, injected close fault, fresh-connection rollback, day-close versus transaction race and finance posting/withdrawn-approval rollback. Found installed PostgreSQL 18 binaries outside PATH. Port 5432 is already listening under an existing process; its database ownership/isolation was not established. No connection, migration or mutation was attempted against that service.
- Exact blocker: existing verifiers require CI=true and exact `127.0.0.1:5432`, `pos_ci/seramet_pos_ci` or `finance_ci/seramet_finance_ci`. No independently verified disposable native instance at those targets. Local installed major version 18 also differs from existing PostgreSQL 16 CI services and coordinator-reported production 17.11.
- Impact: SQLite CAS tests, mocked serializable adapter tests and embedded PostgreSQL compatibility cannot certify native isolation/deadlock/connection behavior.
- Remediation/next action: coordinator uses existing disposable PostgreSQL CI jobs on the exact integrated candidate, or coordinates an owned isolated native target. Do not relax safety guards, stop another service or use production/staging to make tests pass.
- Prerequisites/owner/issue: verified disposable database and matching-version plan; coordinator/CI owner; #289.
- Acceptance evidence required: full exact SHA, native PostgreSQL version, migration/schema parity, independent-connection assertions, rollback evidence and passing probe logs. No native PostgreSQL pass is claimed here.

## PRR-289-integrity-endurance

- Date/module: 2026-12-13; long-duration readiness and certification tooling.
- Severity/priority/status: P1 operational readiness gap; actual 14-hour runtime test NOT RUN and NOT CERTIFIED.
- Inspected source: baseline above; only `tests/e2e/pos-session-soak.spec.ts:4` (15 real minutes), existing load suites, journey tests and `scripts/certification-evidence.mjs` were found. No usable 14-hour integrity runner was present in the inspected paths.
- Attempt/remediation: added `scripts/verify-prp-integrity.mjs` and five contract tests. Default mode runs 31 existing disposable suites once. Opt-in mode paces repeat regression cycles with a 60-second gap, monotonic duration, bounded 20-minute child deadline, one worker, fixed suite selection, environment credential stripping, refusal of dotenv files, exact source fingerprint, strict failed/skipped/todo rejection and small evidence. It never installs, deploys, provisions or connects to a configurable remote target.
- Important limitation: the opt-in mode is **regression endurance**, with fresh test processes and in-memory databases. Even a completed 14-hour run cannot prove a long-lived browser/Worker/connection pool, sustained ledger growth, network recovery or provider/device endurance. `runtimeEnduranceCertified` is always false. Aborted RUNNING summaries and short runs cannot be counted as passed endurance.
- Exact blocker: no established, cost-verified continuous runtime workload and no actual 14-hour execution. The owner authorized a real 14-hour run using existing disposable resources at no extra cost. No suitable continuous runtime harness was found; local free disk fell to about 1.6 GB and free RAM to about 600 MB during validation.
- Next action/prerequisites: coordinator identifies or prepares a robust, isolated, no-extra-cost runtime workload before starting real endurance; establish available disk, load budget, supervision, shutdown/recovery, thresholds and external-provider stubs. Owner: coordinator/performance owner; #289.
- Acceptance evidence required: 14 actual elapsed hours on exact candidate with continuous-process/resource evidence, representative transactions and close reconciliation, concurrency/reconnect/crash assertions, per-hour error/latency/resource metrics and post-run ledger invariants; clearly distinguish simulation and disposable fixtures. No production stress or synthetic data.

## PRR-289-integrity-release-evidence

- Date/module: 2026-12-13; integrated validation, production recovery and promotion coordination.
- Severity/priority/status: P1 handoff; release decision remains external to this lane.
- Source/evidence: coordinator messages in this task, not independently fetched/verified here: encrypted public-schema recovery PASSED run `49088142973` for baseline `88223c7a549339a43bdb9efb39f16d35da77596b`, 328 public tables, full-row digest/schema match within that public scope, no production restore. Reported read-only database PostgreSQL 17.11/schema 39, 22/60 connections, no invalid indexes/lock waits/idle-in-transaction, deadlock counter zero with reset age unknown. This is **not full recovery**, not proof for this branch and not 14-hour evidence.
- Attempt/current state: lane runs targeted isolated checks only. Coordinator reported `npm validate` had reached full Vitest before host reset; completion is unverified and must be recovered from its logs or rerun by that owner. Wrangler login/production operations are outside this lane.
- Impact/exact blocker: cannot infer current integrated CI, live candidate compatibility, full backup coverage or promotion approval from these partial/other-SHA observations.
- Next action/prerequisites: coordinator records recovery scope accurately, verifies its interrupted validation, integrates only reviewed changes, obtains mandatory exact-promotion approval and retains all existing release controls.
- Acceptance/owner/issue: exact integrated SHA and required gates, verified live identity/schema and compatible rollback, explicit owner approval; coordinator owns merge/recovery/release, #289. Six shared registers remain untouched by this branch.

## Commands

Final focused command: `node node_modules/vitest/vitest.mjs run src/server/pass-5-production-foundation.test.ts src/payments/daily-closing.test.ts src/lib/financial-lifecycle.test.ts -t 'offline|unified daily closing|financial lifecycle' --maxWorkers=1 --reporter=json --outputFile=.seramet/prp-integrity/focused.json`.

From this worktree, with already installed dependencies and no dotenv files:

```powershell
node --test scripts/verify-prp-integrity.test.mjs
node scripts/verify-prp-integrity.mjs
```

The following is documentation only, **not run here**:

```powershell
# Paced disposable regression endurance, NOT continuous runtime certification.
node scripts/verify-prp-integrity.mjs --endurance
```

Reports retain the latest full Vitest JSON/output and compact per-cycle counts; they do not accumulate database files, browser videos or build artifacts. Interrupted runs must be treated as incomplete. Do not use the helper as a replacement for existing required CI/release gates.
