# Testing and certification results

Run on 2026-12-19 in a Linux container (Node 22.24) on commit `4bb42c1` (the last code change;
later commits are documentation only). Nothing was run on Windows, on staging or in production.

## Repository validation

| Check                                    | Result                                                                                                                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsc --noEmit`                           | pass                                                                                                                                                                                                                |
| `eslint .`                               | pass — 0 errors, 19 warnings, all in UI files this branch does not touch                                                                                                                                            |
| `vitest run` (full suite)                | **251 files passed, 2 skipped; 2,449 tests passed, 2 skipped, 0 failed**                                                                                                                                            |
| Skipped                                  | `local-runtime-benchmark` (opt-in Phase 3 benchmark) and `local-runtime-crash` (needs the built runtime bundle). The crash test was then run with the bundle built (`scripts/build-local-runtime.mjs`): **passed**. |
| `vite build`                             | pass                                                                                                                                                                                                                |
| `audit:bundle` (production bundle audit) | pass                                                                                                                                                                                                                |
| `verify-cloudflare-events`               | pass                                                                                                                                                                                                                |
| `verify-certification-contract`          | pass (120 UI routes, 33 API modules, 290 test files, no unexpected skip/only)                                                                                                                                       |
| GitHub checks on the pull request        | see the PR (run by CI after push)                                                                                                                                                                                   |

## Phase 4 tests (`npm run test:hybrid-bidirectional`)

End to end (`src/local-runtime/local-runtime-bidirectional.integration.test.ts`; real sync API
handler, real repositories, till on node:sqlite, cloud on the D1 SQLite adapter):

| Test                                                                                           | Proves                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| replays an offline trading session into the cloud with the same records and money, once        | 40 orders / 136 commands (holds, cancels, served, cash, refund) uploaded; same ids, statuses and money for orders, bills, payments, receipts, stock and refunds on both sides; every date BALANCED; full re-upload = all DUPLICATE, cloud unchanged; the cloud's echo is not applied over the till |
| survives lost acknowledgements and a restart mid-upload without doubling anything              | responses lost after commit, till restarted between losses; no duplicates; closing blocked while pending; BALANCED after                                                                                                                                                                           |
| holds a till's sales for review after a forced revocation, and accepts them on retry           | forced revoke while offline → all later sales `AUTHORITY_FENCED`, nothing in the books; till stops selling; manager retries each → accepted once, audited                                                                                                                                          |
| hands a branch back to the cloud only after the till uploaded everything                       | non-forced revoke stays LOCAL until the till uploads and releases; epoch RELEASED; till read-only after                                                                                                                                                                                            |
| holds the late sales and everything after them, then accepts them once finance reopens         | month closed in the cloud during the outage → `CLOSED_PERIOD` + `BLOCKED`, closing blocked; reopen + retry cascade → BALANCED                                                                                                                                                                      |
| re-uploads nothing twice, stops selling, and resumes only under a new epoch with new numbers   | restore from an older backup: old commands recognised as duplicates; selling paused; new epoch only after inbound catch-up, which returns the lost sales; new numbers accepted                                                                                                                     |
| holds … for review and accepts the rest (5 cases)                                              | altered payload, forged fencing token, unknown epoch, cashier of another branch, altered results — each held with the right type; earlier commands accepted; dismissal leaves a reconciliation discrepancy                                                                                         |
| trades for three business days offline, then uploads and balances each day                     | 72-hour outage with simulated time (24 orders over 3 days); sign-in refused past 72 h; all three dates BALANCED                                                                                                                                                                                    |
| settles an M-Pesa bill only after the cloud matched the reference to provider evidence         | see [payment verification](PAYMENT_VERIFICATION.md)                                                                                                                                                                                                                                                |
| fences cloud writes while the till holds the branch, and forwards its changes to cloud records | cloud sale on a LOCAL branch → `HYBRID_WRITER_FENCED`; delegated cancel online once; offline refused                                                                                                                                                                                               |
| costs the cloud the same rules per command without a till                                      | cloud-only statement baseline                                                                                                                                                                                                                                                                      |

Unit (`src/hybrid/phase-4-contracts.test.ts`, 10 tests): replay context determinism and
restoration, refusal of async/nested/malformed contexts; fingerprints ignore cosmetic changes and
catch money changes; ownership matrix coverage, existing storage, no last-write-wins for money;
conflict classification; reconciliation comparison; batch limits.

PostgreSQL (`src/server/hybrid-sync-postgres.test.ts`, compiled migrations on PGlite): writer
guard and grant compare-and-set.

Existing Phase 2/3 hybrid suites (`src/hybrid`, `src/local-runtime`, hybrid server tests): 113
passed, 2 skipped (the two above).

## Defects found by these tests and fixed in this branch

1. Provider evidence that arrived after a reference was uploaded never verified it → the cloud
   now re-checks on every inbox read.
2. A replayed command refused by the closed-day invoice lock (`BUSINESS_DATE_CLOSED`) failed the
   whole batch → now held as `CLOSED_PERIOD`.
3. After a restore from backup, replay used the original record namespace → commands carry the
   restore count and the cloud derives the namespace from it.
4. After a restore, the till ignored the cloud's copies of its own lost sales and could sell on
   a stale drawer → it now applies them, and adopts a new epoch only after catching up.

## Not certified

Windows, 8 GB hardware, staging/production Postgres for the full ingestion path, provider
sandboxes, real network latency, UI. See [known limitations](KNOWN_LIMITATIONS.md).
