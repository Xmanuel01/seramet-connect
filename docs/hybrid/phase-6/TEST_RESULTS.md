# Test results (Phase 6 release candidate)

Branch `feature/hybrid-phase-6-release`, container run on 20 Dec 2026 (Linux x64, 4 vCPU, Node
22.24). CI results for the release pull request are on the PR and are the authoritative record.

## Repository validation

| Check                                             | Result                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Phase 5 head before any Phase 6 change (baseline) | 2,468 passed, 2 skipped, 0 failed                                                    |
| `vitest run` (full suite, Phase 6 code)           | 2,489 passed, 2 skipped, 0 failed (+1 workflow drill added after: 17/17 in its file) |
| `tsc --noEmit`                                    | pass                                                                                 |
| ESLint                                            | 0 errors (19 warnings, all pre-existing in UI files)                                 |
| `vite build`                                      | pass                                                                                 |
| Production bundle secret audit                    | pass                                                                                 |
| Cloudflare events check                           | pass                                                                                 |
| Certification contract (coverage manifest)        | pass                                                                                 |
| No-Lovable source, pilot source policy            | pass                                                                                 |
| `npm audit --omit=dev`                            | 0 vulnerabilities                                                                    |
| Local runtime bundle build                        | pass (49 cloud migrations, local schema v4)                                          |

The 2 skipped are the opt-in benchmarks, run separately below.

## Phase 6 tests

| Area                                    | Test (file)                                                                                                                                                             | Result |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Migration                               | trading restaurant migrates; counts, keys, records and money equal; cloud history/commits/movements untouched; GET only (`local-runtime-migration.integration.test.ts`) | pass   |
| Migration during trading                | cloud trades after download; hub catches up, verifies (≥2 rounds)                                                                                                       | pass   |
| Interrupted migration                   | network lost on the 6th page; resumes, verifies                                                                                                                         | pass   |
| Read-only guard                         | POST refused before any request                                                                                                                                         | pass   |
| Rate limit                              | 429 waited out with the cloud's hint; other errors surface                                                                                                              | pass   |
| Financial tamper                        | +KES 100 on one payment: WORKING_SET + FINANCIAL_TOTAL mismatch, readiness fails, authority refused                                                                     | pass   |
| Swapped row                             | same count, different key: TABLE_KEYS mismatch                                                                                                                          | pass   |
| Hub with its own sales                  | refused (localCommands = 1)                                                                                                                                             | pass   |
| Onboarding                              | stops at ENROLLED; resumes; printer failure blocks; download reused; never activates                                                                                    | pass   |
| Deployment stages                       | gates, owner approval, one step at a time, back always allowed, production refuses ISOLATED_TESTING, audit, CAS (`hybrid-deployment-api.test.ts`)                       | pass   |
| Rollout enforcement                     | authority capability below PILOT refused                                                                                                                                | pass   |
| Authority enforcement                   | cloud lease refused at SHADOW, granted at PILOT (`local-runtime-bidirectional…`)                                                                                        | pass   |
| Alerts                                  | hub and fleet alerts (`operational-alerts.test.ts`)                                                                                                                     | pass   |
| Workflows on the hub                    | kitchen production (station IN_PROGRESS/READY), served, bill, cash, supervisor shift close offline; uploaded; BALANCED                                                  | pass   |
| Phases 1–5 under the new readiness gate | every local runtime, LAN, recovery, crash and bidirectional drill now starts from verified data                                                                         | pass   |

## Workflow coverage across modes (directive §5)

"Hub" = recorded on the branch hub under local authority, offline, then uploaded and reconciled.
"Cloud" = the existing cloud-only test suites. Nothing here used a real payment, marketplace or
eTIMS service; none of their confirmations were simulated as successful.

| Workflow                                        | Cloud-only                 | Hub (offline → upload)                                              | Notes                                                     |
| ----------------------------------------------- | -------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------- |
| POS orders, dine-in, takeaway, delivery channel | yes                        | yes                                                                 | 40-order sessions, 72 h outage                            |
| Held orders                                     | yes                        | yes                                                                 |                                                           |
| KOT and BOT                                     | yes                        | yes (simulated printer)                                             | real printers not tested                                  |
| Kitchen production                              | yes                        | yes (Phase 6 drill)                                                 |                                                           |
| Dispatch, rider settlement                      | yes                        | **no**                                                              | allowed on the hub by policy; needs a rider fixture (R-7) |
| Cash payments                                   | yes                        | yes                                                                 |                                                           |
| M-Pesa                                          | yes (Daraja adapter tests) | reference recorded offline, verified only against provider evidence | no live Daraja call; evidence inserted by the test        |
| Card payments, card refunds                     | partial                    | **no** (refused offline by design)                                  |                                                           |
| Receipts and invoices                           | yes                        | yes                                                                 | eTIMS not tested anywhere here                            |
| Refunds and voids                               | yes                        | yes (cash refund, cancel)                                           |                                                           |
| Inventory movements                             | yes                        | yes (recipe stock posting)                                          |                                                           |
| Shift opening and closing                       | yes                        | yes (Phase 6 drill)                                                 |                                                           |
| End-of-day reconciliation                       | yes                        | yes (BALANCED per day)                                              |                                                           |
| Financial reporting                             | yes                        | cloud only                                                          | reports read the cloud after upload                       |
| Remote management                               | —                          | yes (Phase 5)                                                       |                                                           |
| Marketplace integrations                        | partial                    | **no**                                                              | Uber Eats sandbox only; Glovo/Bolt not connected          |

## Measurements

See [performance report](PERFORMANCE_REPORT.md).

## Not tested here (needs devices, credentials or services)

Windows hardware (any till), physical power cut, real LAN printers, Android app and iPhone
home-screen install, signed installer and automatic updates, Postgres run of migration 0047–0049
and of the verification query, live M-Pesa/marketplace/eTIMS confirmations, Supabase/Worker/
Hyperdrive usage under hybrid load.
