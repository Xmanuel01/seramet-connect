# Testing and certification report

Branch `feature/hybrid-phase-3-local-runtime`, commit `52c1506 (code; documentation commits follow)`, run on 2026-12-19 on Linux
x64 (Node 22.24.0, 4 vCPUs). Nothing below was run on Windows, on till hardware, with physical
printers, or against the live cloud.

## Repository validation

| Check                                               | Result                                     |
| --------------------------------------------------- | ------------------------------------------ |
| `npm run typecheck`                                 | **TSC**                                    |
| `npm run lint`                                      | **LINT**                                   |
| `npm test` (full Vitest suite)                      | **TESTS**                                  |
| `npm run build`                                     | **BUILD**                                  |
| `npm run audit:bundle`                              | **AUDIT**                                  |
| Dependency audit (`scripts/audit-dependencies.mjs`) | **DEPS**                                   |
| `npm run local-runtime:build`                       | Pass (bundle about 1.1 MiB, 47 migrations) |

The skipped test is the resource benchmark, which runs only when asked
(`npm run bench:hybrid-local-runtime`). In GitHub CI the crash test is also skipped, because CI
does not build the runtime bundle before `npm test`; it ran here. No existing test was changed
to make it pass; existing tests run unchanged (`seramet-api*`, `full-day-of-sales`,
`hybrid-sync-api` and the rest of the suite).

## Phase 3 tests

| File                                             | Tests | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------ | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `local-runtime.unit.test.ts`                     | 12    | Routing modes, refusal of silent switching, uncertain retries, failure classification; offline command policy; tender extraction; config safety (loopback, HTTPS, origins); record namespaces; log redaction; single-writer queue                                                                                                                                                                                                                                           |
| `src/hybrid/snapshot-contract.test.ts`           | 4     | No secrets or contact details in the snapshot; tenant/branch scoping of every table; cursor validation; bounded record references                                                                                                                                                                                                                                                                                                                                           |
| `local-runtime.integration.test.ts`              | 1     | Bootstrap of one branch only, offline PIN sign-in, refusal without authority, first local sale with namespaced id and events                                                                                                                                                                                                                                                                                                                                                |
| `local-runtime-api.integration.test.ts`          | 8     | API security (421, 403, 415, 401, 413, CORS/PNA); offline dine-in, takeaway, delivery with cash and change; KOT/BOT printing once; receipts with items and totals; reprint rules; printer failure and UNCERTAIN review; idempotent replay; diagnostics without secrets                                                                                                                                                                                                      |
| `local-runtime-recovery.integration.test.ts`     | 14    | Snapshot endpoints scoped and paged; inbound sync applied before ack, resumed after outage; failed page not acked; staff removal signs people out; PIN lockout without enumeration; offline authorisation expiry; sensitive steps need recent confirmation; stale-grant commit fails cleanly; disk-space floor; backup/restore without number reuse or silent loss; interrupted migration rolled back; corrupt database refused; single instance and stale lock; namespaces |
| `local-runtime-business-day.integration.test.ts` | 2     | Cloud/local parity of subtotal, tax, total, paid; a 120-order offline day (see below)                                                                                                                                                                                                                                                                                                                                                                                       |
| `local-runtime-crash.integration.test.ts`        | 1     | SIGKILL of the packaged runtime during 60 concurrent orders                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `local-runtime-benchmark.integration.test.ts`    | 1     | Resource measurement (opt-in)                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## Financial integrity evidence

- **Parity**: six baskets ordered, billed and settled in cash in the cloud repository and on the
  till give identical subtotal, tax, total and paid.
- **Business day** (commit `52c1506`): 120 orders across dine-in, takeaway and delivery; 9 held
  and restored, 10 cancelled, 101 bills settled in cash (some with change), 32 requests retried
  after simulated lost responses, 3 restarts, 342 commits. Reconciliation: every order exists
  once with a namespaced number; every settled bill PAID with exactly one payment equal to its
  total; cash collected = KES 277,010 = sum of settled bills; receipts = settled bills; recipe
  stock consumption posted once per order (44 movements, 20.25 kg) in state and ledger; outbound
  queue 1..342 without gaps, all HELD; events unique; all documents NOT_SUBMITTED; integrity
  check passes.
- **No false external confirmations**: non-cash settlement refused offline; references stay
  MANUALLY_RECORDED_UNVERIFIED and are unique per method.
- **Crash**: every acknowledged order survives SIGKILL; no partial order (order, owned marker,
  outbox row and order events agree); integrity check passes after restart.

## Failure simulation coverage

| Directive scenario                        | Covered by                                                    | Status                                                      |
| ----------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------- |
| Internet disconnection, cloud API failure | fetch shim offline; unreachable cloud in crash/benchmark runs | Tested                                                      |
| Local runtime termination, abrupt kill    | Crash test (SIGKILL)                                          | Tested (Linux)                                              |
| Unexpected Windows restart, power loss    | -                                                             | **Not tested** (no Windows/hardware)                        |
| Printer disconnection                     | Stub transport failures, UNCERTAIN                            | Tested (no physical printer)                                |
| Duplicate submissions                     | Idempotent replays in API and business-day tests              | Tested                                                      |
| Write contention                          | 60 concurrent HTTP orders through the single-writer queue     | Tested                                                      |
| Insufficient disk space                   | Disk floor test                                               | Tested                                                      |
| Interrupted migration                     | Rolled back and completed on next start                       | Tested                                                      |
| Interrupted sync                          | Failed page not acknowledged; resume after outage             | Tested                                                      |
| Invalid device credentials                | Phase 2 tests; snapshot routes reject bad credentials         | Tested                                                      |
| Expired offline authorisation             | Recovery test                                                 | Tested                                                      |
| Corrupted or incomplete backups           | Corrupt database refused; restore verification                | Partly tested (truncated backup file not separately tested) |
| Conflicting transaction authority         | Stale grant, production refusal, ownership refusal            | Tested                                                      |

## Known limitations

1. **Not verified on Windows**: service registration, ACLs, DPAPI, spooler and USB printing,
   restart policy (TD-PNNN-WINDOWS-CERT).
2. **POS screens still call only the cloud.** The routing rules exist and are tested but are not
   wired in; the offline POS shell (TanStack Start SSR app) is not served locally. Without these
   a cashier cannot yet use the till offline from the existing screens (TD-PNNN-UI-ROUTING).
3. **No upload.** Local commits are HELD. Bidirectional sync is not complete (Phase 4).
4. **Local authority is refused in production** by design; production restaurants are unaffected
   and cannot use offline selling yet.
5. **Memory after load** 176–180 MiB RSS after 300 open orders, above the 150 MB idle target;
   idle is about 80 MiB (TD-PNNN-MEMORY). Commit latency grows with the open working set
   (TD-PNNN-WORKING-SET).
6. **Engine money uses JavaScript numbers in major units** with rounding helpers, the same in the
   cloud and on the till; moving to integer minor units is a cloud-wide change (TD-PNNN-ENGINE-MONEY).
7. **Customer-facing numbers equal record ids** (namespaced); no separate preallocated document
   ranges (TD-PNNN-DOCUMENT-NUMBERS). Needs the owner's decision on eTIMS-compatible numbering.
8. **Printing**: text ESC/POS KOT, BOT and receipts only; invoices, delivery notes, reports,
   logos and printer availability probing are not wired; no physical printer tested.
9. **Not offline**: day close, period close, procurement, production batches, payroll,
   marketplace and QR orders, M-Pesa/card, configuration changes.
10. **Owners without a branch assignment cannot sign in offline**; staff contact details are not
    on the till.
11. **Live database not encrypted at rest** (backups are). BitLocker recommended.
12. **Stock reference defect (pre-existing, cloud too)**: an order producing two stock movements
    cannot settle (KI-PNNN-STOCK-REFERENCE). No production recipes use this path today.
13. **No negative-stock policy** setting (engine floors stock at zero).
14. **Retention**: local inbound event rows and HELD outbound rows are not pruned (TD-PNNN-LOCAL-RETENTION).
15. **Backup key** lives only in the till's secret store (TD-PNNN-BACKUP-KEY).
16. **Build** imports `rolldown` transitively through Vite (TD-PNNN-BUILD-ROLLDOWN).
17. `node:sqlite` prints an experimental warning on Node 22.

## Readiness assessment

Weights reflect the directive's definition of done; Done = full weight, Partial = half, Not done
= 0. "Done" means implemented and tested on Linux with test fixtures; nothing is
production-verified.

| Area (weight)                            | Status  | Evidence                                                                      |
| ---------------------------------------- | ------- | ----------------------------------------------------------------------------- |
| Standalone runtime and lifecycle (10)    | Done    | Packaged runtime, lock, start/stop, crash test                                |
| Embedded database and migrations (10)    | Done    | WAL/FULL, migrations, integrity, corruption tests                             |
| Atomic engine, idempotency, outbox (10)  | Done    | Crash and business-day tests                                                  |
| Offline orders and cash (10)             | Done    | API and business-day tests                                                    |
| Payment controls (5)                     | Done    | Non-cash refused, unverified references                                       |
| Inventory (5)                            | Partial | Recipe consumption verified; stock reference defect; no negative-stock policy |
| Printing (5)                             | Partial | Queue and formats tested with stub; no physical printer, no invoices/logos    |
| Offline authentication (5)               | Done    | Recovery tests                                                                |
| Local API (5)                            | Done    | API security tests                                                            |
| Frontend routing and offline assets (10) | Partial | Rules and tests only; not wired; no offline shell                             |
| Bootstrap and inbound sync (5)           | Done    | Recovery tests                                                                |
| Durable outbound queue (5)               | Done    | HELD, gap-free (upload is Phase 4 by scope)                                   |
| Backup and restore (5)                   | Done    | Recovery test                                                                 |
| Windows service (5)                      | Partial | Scripts written, not run on Windows                                           |
| Resource efficiency (5)                  | Partial | Measured; memory after load above target                                      |

Weighted total: **85 / 100** for the Phase 3 implementation in the test environment (sum of the
table, not a measured quantity). **Production readiness: not ready**, by design: local authority
is refused for production installations until Phase 4, and items 1–2 above block any pilot.
