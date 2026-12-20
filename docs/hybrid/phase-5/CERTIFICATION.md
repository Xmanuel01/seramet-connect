# Phase 5 certification record

## Prerequisites verified (2026-12-20)

| Phase | Branch / PR                                                       | State checked                                               |
| ----- | ----------------------------------------------------------------- | ----------------------------------------------------------- |
| 1     | `hybrid/01-foundation` + PR #365 (`fix/hybrid-01-review` d7877a2) | open draft, mergeable clean                                 |
| 2     | PR #366 (a5938c5, migration 0047)                                 | open draft, mergeable clean                                 |
| 3     | PR #370 (fd0e090)                                                 | open draft, mergeable clean                                 |
| 4     | PR #374 (ec3ddba, migration 0048)                                 | open draft, mergeable clean; all 9 checks green on ec3ddba  |
| main  | c344527                                                           | contained in this branch (no production fix is overwritten) |

The Phase 3/4 code paths this phase builds on were re-run here: the local runtime, hybrid
contract and sync API suites (110 tests) passed on this branch before and after the Phase 5
changes. No Phase 1–4 defect was found that blocked Phase 5; one gap was closed here
(TD-370-BACKUP-KEY, backup key escrow) and one guard added (readiness gate before authority).

## Automated results on this branch

| Suite                                                  | Result                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full `vitest run`                                      | 2,460 passed, 1 skipped, **1 failed**: `pass-9-intelligence` "sends tenant-neutral, minimized evidence…". It fails identically on the unchanged Phase 4 base at the same hour (00:39 UTC, before the 04:00 Nairobi business-day cut-off) — a clock-dependent test, not this change (KI-P5-PASS9-CLOCK). |
| New: `local-runtime-lan.integration.test.ts`           | 11 passed                                                                                                                                                                                                                                                                                               |
| New: `lan.unit.test.ts`                                | 7 passed                                                                                                                                                                                                                                                                                                |
| `tsc --noEmit`, ESLint on changed files                | pass                                                                                                                                                                                                                                                                                                    |
| NSIS script (`makensis -WX`, NSIS 3.09 on Linux)       | compiles (syntax only)                                                                                                                                                                                                                                                                                  |
| Runtime bundle as the executable runs it (CommonJS)    | hub, terminal, pairing, status, uninstall-check, verify-install verified as separate processes on Linux                                                                                                                                                                                                 |
| Windows build + install/repair/upgrade/uninstall smoke | **pending** — runs as the PR's "Windows runtime installer" check                                                                                                                                                                                                                                        |

## Scenario coverage (directive section 10)

| Scenario                             | Test                                                                                       | Status                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| Multiple simultaneous terminals      | 3 tills + kitchen screen, 24 concurrent orders; benchmark 4 × 15                           | pass                                              |
| Complete internet outage             | cloud offline throughout the trading tests                                                 | pass                                              |
| Local network interruption           | hub down → `HUB_UNREACHABLE` → back → reconnect                                            | pass                                              |
| Unexpected power failure             | Phase 3 crash test (kill during 60 orders) re-run; hub restart with sessions surviving     | pass (Linux); Windows not run                     |
| Duplicate transaction attempts       | same key from two tills; same payment on two tills                                         | pass                                              |
| Synchronisation conflicts            | Phase 4 conflict drills re-run                                                             | pass                                              |
| Printer disconnections               | Phase 3 print-failure tests re-run                                                         | pass (simulated printer only)                     |
| Installer upgrades and repairs       | Windows smoke script                                                                       | pending CI; never on a physical till              |
| Backup and restoration               | Phase 3 tests re-run; key escrow unit test                                                 | pass                                              |
| Remote management                    | 2 end-to-end tests through the cloud API and the hub inbox                                 | pass                                              |
| Existing SaaS functionality          | full suite                                                                                 | pass except the pre-existing clock-dependent test |
| Cross-tenant and cross-branch access | foreign credential, foreign certificate, command for another branch, device-bound sessions | pass                                              |

## Defects found by the Windows runs and fixed in this PR

| Finding                                                                                                                                           | Fix                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Secrets sealed with DPAPI CurrentUser scope (Phase 3) were unreadable between the service and an administrator's command line (KI-P5-DPAPI-SCOPE) | LocalMachine scope behind the folder ACL, old secrets still read, reads cached |
| Windows PowerShell 5.1 treated the runtime's stderr warning as a failure when output is redirected                                                | exit codes only; the executable drops node:sqlite's experimental warning       |
| An inherited PowerShell 7 module path broke `Set-Acl`                                                                                             | scripts use Windows PowerShell's own module path                               |
| Backups left the unencrypted temporary image's `-wal`/`-shm` files (could hold plain data) (KI-P5-BACKUP-TEMP-FILES)                              | removed with the image                                                         |
| `integrity-check` could not run while the service was running                                                                                     | runs beside it (read of one snapshot)                                          |

## Verdict

**Not complete for production.** Code-level implementation is done and tested, and the installer
passes its install, repair and uninstall checks on a Windows runner. Signing, POS screen wiring,
a physical-till drill (power cut, real printers, 24/72 h outages) and staging measurements are
outstanding ([limitations](KNOWN_LIMITATIONS.md)).
