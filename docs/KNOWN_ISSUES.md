# Known issues and evidence

## KI-398 — Full-day end-of-day certification findings

2026-12-21, base `main` at `47967d91`, issue [#398](https://github.com/Xmanuel01/seramet-connect/issues/398). Found by `src/server/full-day-simulation.test.ts` (SQLite and compiled PostgreSQL). Report: [FULL_DAY_EOD_CERTIFICATION_2026-12-21.md](FULL_DAY_EOD_CERTIFICATION_2026-12-21.md).

### KI-398-APP-ORDER-BLOCKS-CLOSE

- **Status:** high, fixed in the #398 PR, not deployed.
- **Cause:**
  - A delivery-app order the app collected for (payment `PROVIDER_RECEIVABLE`, created through `upsertAndSendKitchen` with `appOrder`) has no till payment, so it never reaches `PAID`.
  - `financialCloseReadiness` (`src/lib/financial-lifecycle.ts:214-221` at base) counted it as `OPEN_ORDER`.
  - The close exemption in `src/payments/daily-closing.ts:535-552` covers only orders with an outstanding `OPEN`/`PARTIAL`/`PENDING` invoice.
  - Separately, `markOrderServed` (`src/lib/transaction-engine.ts:2676`) did not set `externalSource.completedAt`, so the marketplace summary listed served orders as open, carried forward.
- **Impact:** any branch that takes a manual Glovo, Uber Eats or Bolt order cannot close that business day.
- **Live evidence:** a read-only `SELECT` on 2026-12-21 found Ngong `ORD-00001` (Glovo, 2026-12-15) with payment `PROVIDER_RECEIVABLE` and status `SENT_TO_KITCHEN`. Even once served, it would block the 15 Dec close on `47967d91`.
- **Fix:**
  - A served `PROVIDER_RECEIVABLE` order is no longer open. App orders still in the kitchen keep blocking.
  - `markOrderServed` now records completion.
- **Acceptance:**
  - `src/lib/financial-lifecycle.test.ts` "does not hold the day open for a delivery-app order…".
  - The simulation closes with 12 Glovo orders: 12 fulfilled, none open, KES 10,600 outstanding.
  - After deployment: the Ngong 15 Dec order is marked served and the day closes (see PRR-398).

### KI-398-CLOSING-PDF-CASH-OUT

- **Status:** medium, fixed in the #398 PR, not deployed.
- **Cause:** `src/server/daily-closing-report.ts:580-595` at base printed one cash-movement type and "N more entries".
- **Impact:** safe drops and refunds were missing from the 3-page PDF, as was any line for money owed by delivery apps. In the simulation, KES 153,000 of safe drops was not printed, and KES 10,600 of sales vs collections went unexplained.
- **Fix:**
  - Safe drops print, and all other movements print as one total, in the same two lines.
  - A new "Owed by delivery apps (N orders)" row.
  - The timezone and closing-mode notes are joined, so the worst-case layout fixture still fits 3 pages.
- **Acceptance:** `daily-closing-report.test.ts` passes with 3 pages, and the simulation's PDF text shows the rows.

### KI-398-NONCASH-REFUND-BLOCKED

- **Status:** high, open, owner decision.
- **Cause:**
  - `src/payments/refund-eligibility.ts:12-22` refunds only payments with `settlementStatus` `SETTLED` or `NOT_REQUIRED`.
  - Non-cash payments are created `PENDING`, for example at `src/payments/payment-orchestrator.ts:1851` and `src/lib/transaction-engine.ts:3343,3408,3444`.
  - A repository search at `47967d91` found no code that sets a payment's `settlementStatus` to `SETTLED`.
- **Reproduction:** settle an invoice by M-Pesa with a reference, then request a refund of any amount by M-Pesa. It fails with "Refund exceeds the remaining confirmed collection for this method".
- **Impact:** M-Pesa, card and bank sales cannot be refunded in Seramet; only cash can. The day still closes.
- **What was tried:** the simulation's M-Pesa refund was replaced with a cash refund. Nothing in the code was changed.
- **Owner decision needed:** either mark payments `SETTLED` when settlement or bank matching confirms them (`postSettlement` / reconciliation), or allow refunds of payments that carry a verified provider reference. Refunding money that may not have arrived is a payment-control risk.
- **Acceptance:** a test where an M-Pesa sale is confirmed, refunded by M-Pesa and the day closes, with the refund on the closing record.

### KI-398-VOID-VAT-ROUNDING

- **Status:** low, open.
- **Finding:** after `voidOrder` removes a line from an issued invoice, the corrected invoice's VAT can differ by one cent from the till's `vatTotals` for the same remaining lines. In the simulation the corrected invoice had KES 150.00 total and KES 20.68 VAT; the till's calculation gives KES 20.69.
- **Impact:** the day's VAT equals the sum of recorded invoices, so the close balances, but the corrected invoice disagrees with a fresh sale of the same items by up to KES 0.01.
- **Next step:** compare the void recomputation in `transaction-engine.ts` with `vatTotals` rounding (largest-group remainder). Use one function for both.
- **Acceptance:** a test that a voided-then-corrected invoice and a new invoice of the same lines carry equal VAT.


## KI-371 — Image Manager bulk quota exhaustion

- 2026-12-19, P1, candidate pending production verification. Owner: platform and menu team, [#371](https://github.com/Xmanuel01/seramet-connect/issues/371), branch `fix/menu-photo-quota-recovery`.
- Evidence at `c344527c`: `src/menu-images/service.ts:1014` debited the business before provider admission. Cooldowns and lease conflicts became failures, with ordinary job retries consuming more quota. `src/routes/menu-images.tsx:291` counted failed searches as completed. Report: 326 failures, 10 reviews, 100% progress. Read-only production aggregates confirmed daily-limit, cooldown and lease errors. Counts include multiple runs, not unique external requests.
- Impact: bulk photo sourcing stalls; existing orders and photos need no repair. Candidate reserves counters atomically, staggers jobs, reschedules blocked searches in `src/server/workers.ts` and separates waiting, failed and completed progress. No quota reset, schema change or automatic replay of historical failures.
- [PR #373](https://github.com/Xmanuel01/seramet-connect/pull/373) verification: the initial live test at `4c52b49f` timed out with zero reviews. Openverse returned no usable candidates for the expanded Ugali query, Commons reported search overload, and the disposable queue ignored initial delivery delays. The revised automatic Openverse query uses the dish name for discovery and expanded terms for ranking. The local queue now honors delays. All three Playwright cases passed, including four eligible candidates and two approvals with real source verification on a disposable tenant, and a separate simulated 326-failure retry.
- Gate: exact-candidate CI and owner promotion, active durable scheduler and provider capacity. Operator: use **Retry failed** once for unexpired failures. Accept when the previous reviews remain, blocked work resumes after reset without exhausting attempts, and failed rows no longer produce a full progress bar. Production batch recovery not yet verified.

| ID                                 | Status                                                                                                                                                                                                        | Description                                                                                                                                                                                                                                                                                                                                                                                                 | Evidence / next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KI-001                             | Candidate validated, not deployed                                                                                                                                                                             | Historical CI dependency audit, inventory fixture and interrupted menu-import browser failures.                                                                                                                                                                                                                                                                                                             | [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); candidate-specific six checks passed on c72947e. Main-based docs PR #291 head 735690b5 failed dependency audit on 13 Dec ([CI run](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208)); cross-spawn critical/high and minimatch moderate findings, downstream checks skipped. Resolve using the separately approved stabilisation candidate, then validate exact release SHA. Do not claim production resolution. |
| KI-002                             | Baseline identity verified; UI acceptance pending                                                                                                                                                             | Production at 88223c7a contains #280 unchanged in src/routes/marketplace.tsx. This does not include the new HC corrections.                                                                                                                                                                                                                                                                                 | [#280](https://github.com/Xmanuel01/seramet-connect/pull/280), [release gate](PRODUCTION_READINESS.md), [Worker evidence](PRP_CLOUDFLARE_EVIDENCE.md).                                                                                                                                                                                                                                                                                                                                                                                                                |
| KI-003                             | Reproduced; fix in review, not deployed                                                                                                                                                                       | Owner reported marketplace integration/order-entry complexity and prior missing Uber Eats orders/connection.                                                                                                                                                                                                                                                                                                | Root causes and fix in [KI-003 follow-up](#ki-003-follow-up-2026-12-14-high-fix-in-review) below. Do not replay live orders.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| KI-330-RECEIPT-LOGO-RASTER         | Fixed in branch `claude/nifty-albattani-f0v4ej`; not released, physical acceptance pending                                                                                                                    | Image-mode (raster) printers printed bills, receipts and invoices without the saved receipt logo since typeset v3 printing (96f1188). Text-mode printers were unaffected.                                                                                                                                                                                                                                   | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-330-SLIP-DETAILS                | Implemented in branch `claude/nifty-albattani-f0v4ej`; not released, owner review of printed output pending                                                                                                   | Owner reported bills, invoices and receipts print too short and sparse.                                                                                                                                                                                                                                                                                                                                     | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-330-PRINTERS-PAGE-CRASH         | Page fix merged to main in #331 (c4cabf9); save warning in #340; production acceptance pending                                                                                                                | Printers page showed "This page didn't load" in production when two printers claim the same station.                                                                                                                                                                                                                                                                                                        | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| SEC-358-ANY-DEVICE-PIN             | Implemented in PR [#358](https://github.com/Xmanuel01/seramet-connect/pull/358); not merged, not released                                                                                                     | Owner asked (18 Dec 2026) that anyone with a login can sign in on any device. Staff PIN sign-in was refused on every device that isn't an enrolled till.                                                                                                                                                                                                                                                    | See section below. Needs migration 0046 applied before the Worker that expects schema 46.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| KI-366-CAPTURE-RACE-409            | Accepted by design, PR [#366](https://github.com/Xmanuel01/seramet-connect/pull/366); not released                                                                                                            | With hybrid event capture, a sale that commits at the exact moment an installation is enrolled or the last one revoked gets one "changed concurrently, retry" (409) and writes nothing.                                                                                                                                                                                                                     | Test "refuses a commit whose capture state changed after it was read" in `src/server/hybrid-sync-api.test.ts`; existing clients retry conflicts. [Guarantees](hybrid/phase-2/GUARANTEES_AND_RECOVERY.md).                                                                                                                                                                                                                                                                                                                                                             |
| KI-366-FAIL-CLOSED-CONTRACT        | Accepted by design, PR #366; not released                                                                                                                                                                     | For a restaurant with capture on, committing a transaction collection that has no event contract fails the commit rather than dropping its event.                                                                                                                                                                                                                                                           | `src/hybrid/domain-events.test.ts` fails if a persisted collection lacks a contract, so this cannot ship unnoticed.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-370-STOCK-REFERENCE             | Found 2026-12-19 while testing hybrid Phase 3 (PR #370); pre-existing in main and production schema; not fixed                                                                                                | An order whose recipes produce two stock movements (two lines that consume stock, or one recipe with two ingredients) cannot be settled: the unique index `uq_authoritative_stock_movement_reference` allows one `state:stockMovements` row per (tenant, branch, reference = order id), so the second movement fails the commit with "changed concurrently" (409). Same in the cloud and on the local till. | Reproduced with the cloud repository in a scratch test; production index confirmed read-only (2026-12-19); production has no `state:recipes`, `state:inventory` or `state:stockMovements` rows today, so no live sale is affected. Fix needs an owner decision: aggregate consumption per SKU into one movement per order, or widen the index (migration).                                                                                                                                                                                                            |
| KI-370-LOCAL-RUNTIME-NOT-WIRED     | Accepted for Phase 3, PR #370; not released                                                                                                                                                                   | The local runtime trades offline through its API and tests, but the POS screens still call only the cloud, and the POS shell is not served offline. A cashier cannot use it from today's screens yet.                                                                                                                                                                                                       | [Phase 3 limitations](hybrid/phase-3/CERTIFICATION.md#known-limitations); Phase 4 item 6.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| KI-370-WINDOWS-UNVERIFIED          | Open, PR #370                                                                                                                                                                                                 | Windows service scripts, ACLs, DPAPI and spooler printing were written on Linux and never run on Windows.                                                                                                                                                                                                                                                                                                   | Certify on a test till before any pilot ([Windows service](hybrid/phase-3/WINDOWS_SERVICE.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| KI-P5-PASS9-CLOCK                  | Found 2026-12-20 while certifying hybrid Phase 5; pre-existing (fails identically on the Phase 4 base ec3ddba); not fixed                                                                                     | `src/intelligence/pass-9-intelligence.test.ts` "sends tenant-neutral, minimized evidence to a managed gateway" (line 478) fails when run between 00:00 and 04:00 Nairobi: the business day is still the previous date (240-minute cut-off), the evidence has no data, and the expected `UNTRUSTED_INSTRUCTION_TEXT` marker is absent. Passes at other hours.                                                | Reproduced at 00:39 UTC on both branches; GitHub's validate job failed the same way at 00:56 UTC and passed after 01:00 UTC. Fix: give the test a fixed clock. Acceptance: passes at any hour.                                                                                                                                                                                                                                                                                                                                                                        |
| KI-P5-DPAPI-SCOPE                  | Found 2026-12-20 in Phase 3 code (PR #370) while preparing the Phase 5 Windows checks; fixed in the Phase 5 PR, not released                                                                                  | The secret store sealed secrets with DPAPI CurrentUser scope, so secrets the service (LOCAL SERVICE) created could not be read by an administrator's command line and vice versa (enrolment, pairing codes, key export). Each read also started PowerShell.                                                                                                                                                 | Now LocalMachine scope behind the data-folder ACL, with CurrentUser fallback for old secrets and an in-process cache (`src/local-runtime/secret-store.ts`). Acceptance: the Windows smoke step "pairing code beside the running service" passes.                                                                                                                                                                                                                                                                                                                      |
| KI-P5-WINDOWS-INSTALLER-UNVERIFIED | Open, Phase 5 PR; not released                                                                                                                                                                                | The installer passed 23 install, repair and uninstall checks on GitHub's Windows runner (commit 81ea0e2), but has never run on a till: no power cut, real printers, version-to-version upgrade or multi-PC network.                                                                                                                                                                                         | Run the [Windows installer checks](hybrid/phase-5/WINDOWS_INSTALLER.md#automated-checks) and a power-cut drill on a test till.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| KI-P5-BACKUP-TEMP-FILES            | Found 2026-12-20 on the Windows runner in Phase 3 code (PR #370); fixed in the Phase 5 PR, not released                                                                                                       | Each backup left the unencrypted temporary image's `-wal` and `-shm` files in the backups folder; a WAL can hold plain business data.                                                                                                                                                                                                                                                                       | `removeDatabaseFiles` in `src/local-runtime/backup.ts`; Windows check "no unencrypted temporary files left in backups" passes.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| KI-P5-INSTALLER-UNSIGNED           | Open; owner decision 2026-12-20: no budget for a certificate now (Azure Artifact Signing public trust excludes Kenyan companies). Not a blocker for Seramet's own pilot; blocks selling to other restaurants. | No code-signing certificate exists; installers are named `-UNSIGNED` and automatic updates cannot start.                                                                                                                                                                                                                                                                                                    | [Code signing](hybrid/phase-5/CODE_SIGNING.md); SmartScreen steps and SHA-256 check in [onboarding](hybrid/phase-6/ONBOARDING.md).                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| KI-P6-AUTHORITY-UNVERIFIED-DATA    | Found 2026-12-20 in Phase 3/5 code while certifying Phase 6; fixed in the Phase 6 PR, not released                                                                                                            | A hub could take transaction authority over downloaded data that had only been count-checked (same count with a missing and an extra row, or different amounts, passed).                                                                                                                                                                                                                                    | `MIGRATION_VERIFIED` readiness check (`src/local-runtime/readiness.ts`) after content and money verification (`src/local-runtime/migration.ts`). Acceptance: `local-runtime-migration.integration.test.ts` tamper and swapped-row tests.                                                                                                                                                                                                                                                                                                                              |
| KI-P6-BOOTSTRAP-RATE-LIMIT         | Found 2026-12-20 (Phase 6 test with small pages); fixed in the Phase 6 PR, not released                                                                                                                       | The download failed outright when the cloud's per-installation limit (120 requests/min) answered 429, which a large restaurant's first download can reach.                                                                                                                                                                                                                                                  | `patientCloud` waits out 429/503 with the cloud's hint. Acceptance: rate-limit unit test.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| KI-P6-LAN-BENCH-TIMEOUT            | Found 2026-12-20; fixed in the Phase 6 PR                                                                                                                                                                     | The opt-in LAN benchmark had no timeout and failed at Vitest's 5 s default.                                                                                                                                                                                                                                                                                                                                 | 180 s timeout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| KI-P6-HUB-NOT-ON-POS               | Code in PR (branch `feature/hybrid-pos-hub-routing`, on top of #377), 2026-12-20; open until a real browser and till pass                                                                                     | The cashier screens called only the cloud, so a hub could not take a branch's sales from Seramet's screens. Blocks PILOT.                                                                                                                                                                                                                                                                                   | Done in code: hub client (`src/lib/hybrid-hub-client.ts`) wired into `use-transaction-engine.ts` and the menu, hub PIN sign-in, recovery mode ([POS on the hub](hybrid/phase-6/POS_HUB_ROUTING.md)). Acceptance still needed: Chrome/Edge on `pos.seramet.co.ke` against a Windows hub and a terminal (KI-P6-POS-HUB-BROWSER).                                                                                                                                                                                                                                        |
| KI-P6-POS-HUB-BROWSER              | Open, 2026-12-20                                                                                                                                                                                              | The hub routing has run only in node (same client code, real hub, browser origin). Private Network Access preflight, Chrome/Edge's local network permission prompt and React rendering of the hook in hub modes are unverified.                                                                                                                                                                             | Run the POS on a Westlands PC with the hub and one terminal; record the prompt, the PIN dialog, a full order-to-receipt flow, a hub stop, and a reload and a restart with the network cable out (offline page). Owner: engineering with the on-site drill (R-4).                                                                                                                                                                                                                                                                                                      |
| KI-P6-POS-HUB-UNTRACKED-RETRY      | Open, 2026-12-20, `src/hooks/use-transaction-engine.ts` hub path                                                                                                                                              | Only `upsertOrderDraft`, `upsertAndSendKitchen` and `requestBillWithDraft` keep a recovery key. If the hub's reply to any other command (for example a payment) is lost, the cashier's retry gets a new key; the expected-revision check refuses most stale retries, but not all. Same behaviour as the cloud path for commands that are not queued offline.                                                | Extend the recovery marker to settlement and refund commands, or retry once automatically with the same key after the hub answers again.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| KI-P6-POS-HUB-CLOUD-QUEUE          | Open, 2026-12-20                                                                                                                                                                                              | A till whose browser still holds offline commands for the cloud is refused hub sales (by design, so a sale is not recorded twice), and no screen lets a manager resolve those commands while the cloud is fenced.                                                                                                                                                                                           | Cutover check: every till online with no pending offline commands before PILOT ([POS on the hub](hybrid/phase-6/POS_HUB_ROUTING.md)). Add a manager resolution screen.                                                                                                                                                                                                                                                                                                                                                                                                |
| KI-P6-OFFLINE-START-ONE-PERSON     | Open, 2026-12-20, `src/lib/pos-offline-shell.ts`                                                                                                                                                              | After a browser restart during an internet outage, only the person whose start-up record is saved on that till can open the POS (with their PIN on the hub). Another cashier cannot sign in until the internet returns, because their identity, permissions and module access come from the cloud.                                                                                                          | Build the offline start from the hub's own session (`auth/staff`, `auth/session`) with module access derived on the hub. Owner decision whether one person per till is acceptable for the pilot.                                                                                                                                                                                                                                                                                                                                                                      |
| KI-P6-POS-HUB-CSP                  | Fixed 2026-12-20 in PR #378, not released                                                                                                                                                                     | The page's Content-Security-Policy allowed loopback calls only to the print bridge (48777), so a browser would have blocked every request to the branch service (47821).                                                                                                                                                                                                                                    | `connect-src` now includes `127.0.0.1:47821` and `localhost:47821` (`src/server.ts`). Acceptance: real-browser check (KI-P6-POS-HUB-BROWSER).                                                                                                                                                                                                                                                                                                                                                                                                                         |
| KI-P6-RIDER-ON-HUB                 | Open, 2026-12-20                                                                                                                                                                                              | Delivery dispatch and rider cash settlement are allowed on the hub but no hub drill covers them (needs rider staff, attendance, own-delivery channel in the fixture).                                                                                                                                                                                                                                       | Add the fixture and a drill to `local-runtime-bidirectional.integration.test.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| KI-P5-WAITER-PHONES                | Open, Phase 5 PR                                                                                                                                                                                              | Phones and browser-only devices have no pairing screen and do not trust the hub's self-signed certificate; waiter devices must be Windows terminals for now.                                                                                                                                                                                                                                                | [L5-3](hybrid/phase-5/KNOWN_LIMITATIONS.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| KI-P4-FORCED-REVOKE-REVIEW         | Accepted by design, Phase 4 PR; not released                                                                                                                                                                  | After a manager force-revokes a branch from an unreachable till, every sale that till recorded afterwards arrives later as a held `AUTHORITY_FENCED` conflict that a manager must retry or dismiss.                                                                                                                                                                                                         | Drill "holds a till's sales for review after a forced revocation"; [authority model](hybrid/phase-4/TRANSACTION_AUTHORITY_MODEL.md#partitions).                                                                                                                                                                                                                                                                                                                                                                                                                       |
| KI-P4-MARKETPLACE-ACK-UNREVIEWED   | Open, Phase 4 PR; not released                                                                                                                                                                                | Provider acknowledgement models (Uber Eats, Glovo, Bolt Food) were not reviewed for branches run by a till; no provider was tested in Phase 4.                                                                                                                                                                                                                                                              | Review per provider before any marketplace branch goes hybrid ([L-7](hybrid/phase-4/KNOWN_LIMITATIONS.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| KI-P4-NO-MANAGER-UI                | Open, Phase 4 PR; not released                                                                                                                                                                                | Authority grant/handover, conflicts, payment-reference decisions and branch freshness have APIs but no screens.                                                                                                                                                                                                                                                                                             | Phase 5 ([requirements](hybrid/phase-4/PHASE_5_REQUIREMENTS.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ID                                 | Status                                                                                                                                                                                                        | Description                                                                                                                                                                                                                                                                                                                                                                                                 | Evidence / next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------         | -----------------------------------------------------------------------------------------------------------                                                                                                   | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------                                                                                                                                                                                                                                   | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KI-001                             | Candidate validated, not deployed                                                                                                                                                                             | Historical CI dependency audit, inventory fixture and interrupted menu-import browser failures.                                                                                                                                                                                                                                                                                                             | [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); candidate-specific six checks passed on c72947e. Main-based docs PR #291 head 735690b5 failed dependency audit on 13 Dec ([CI run](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208)); cross-spawn critical/high and minimatch moderate findings, downstream checks skipped. Resolve using the separately approved stabilisation candidate, then validate exact release SHA. Do not claim production resolution. |
| KI-002                             | Baseline identity verified; UI acceptance pending                                                                                                                                                             | Production at 88223c7a contains #280 unchanged in src/routes/marketplace.tsx. This does not include the new HC corrections.                                                                                                                                                                                                                                                                                 | [#280](https://github.com/Xmanuel01/seramet-connect/pull/280), [release gate](PRODUCTION_READINESS.md), [Worker evidence](PRP_CLOUDFLARE_EVIDENCE.md).                                                                                                                                                                                                                                                                                                                                                                                                                |
| KI-003                             | Reproduced; fix in review, not deployed                                                                                                                                                                       | Owner reported marketplace integration/order-entry complexity and prior missing Uber Eats orders/connection.                                                                                                                                                                                                                                                                                                | Root causes and fix in [KI-003 follow-up](#ki-003-follow-up-2026-12-14-high-fix-in-review) below. Do not replay live orders.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| KI-330-RECEIPT-LOGO-RASTER         | Fixed in branch `claude/nifty-albattani-f0v4ej`; not released, physical acceptance pending                                                                                                                    | Image-mode (raster) printers printed bills, receipts and invoices without the saved receipt logo since typeset v3 printing (96f1188). Text-mode printers were unaffected.                                                                                                                                                                                                                                   | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-330-SLIP-DETAILS                | Implemented in branch `claude/nifty-albattani-f0v4ej`; not released, owner review of printed output pending                                                                                                   | Owner reported bills, invoices and receipts print too short and sparse.                                                                                                                                                                                                                                                                                                                                     | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-330-PRINTERS-PAGE-CRASH         | Fixed in branch `claude/nifty-albattani-f0v4ej`; not released                                                                                                                                                 | Printers page showed "This page didn't load" in production when two printers claim the same station.                                                                                                                                                                                                                                                                                                        | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| BRANCH-364-ADD-FORM-HIDDEN | Fixed in PR [#364](https://github.com/Xmanuel01/seramet-connect/pull/364); not merged, not released | Setup › Branches hid the add-branch form until the first branch went live, so restaurants registered a second business instead of adding a branch. | See section below. |
| BRANCH-364-MONA-SEPARATE-BUSINESS | In progress; old Westlands test business switched off 19 Dec, Westlands branch to be added after #364 release | Mona Swahili's Ngong location is a separate business (tenant `b06dee43…`) from the Westlands business (tenant `17e9baba…`). | See section below. Live data change; plan only. |
| SEC-364-ORPHANED-OWNER-LOGIN | Open; owner decision needed | The Westlands business's only owner sign-in points to an identity that no longer exists in Supabase Auth, so signing up again with the same email found no restaurant. | See section below. |
| SEC-385-HUB-STALE-ROLES | Fixed in release PR [#385](https://github.com/Xmanuel01/seramet-connect/pull/385); hub not switched on anywhere | A hub's configuration refresh deleted `user_branches` before `user_roles`, `users` and PIN rows, whose scope is read through `user_branches`, so a removed role kept granting its permissions on the hub. | Staff IDs are captured before the deletes (`src/local-runtime/sync-client.ts`); test "replaces a changed role after a configuration change" fails on the old code. |
| SEC-385-HUB-PAY-VISIBLE | Fixed in release PR #385; hub not switched on anywhere | The hub's transaction read and mutation responses returned the full state, including employees' monthly pay, to any cashier. | Hub responses now use the cloud's `filterStateForActor` (moved to `src/lib/transaction-read-filter.ts`); test "hides staff pay from a cashier, as the cloud does". |
| KI-385-HUB-KITCHEN-READ | Open; pilot item, hub not switched on anywhere | Kitchen-only and bar-only staff (`kitchen.view`/`kitchen.operate` without order permissions) are refused by the hub's transaction and kitchen-ticket reads, and the hub has no per-person station access. | Cloud gives them a station-filtered view (`staff-device-policy.ts`). Add station access to the hub snapshot and the same filtered read before kitchen screens run on a hub. |
| KI-372-STOCK-REFERENCE | Fixed in PR #372; not merged, not released | An order whose recipes post two stock movements (two lines that consume stock, or a recipe with two ingredients), and a purchase order received in more than one line, could not be saved: the index `uq_authoritative_stock_movement_reference` allows one `state:stockMovements` row per (tenant, branch, reference), and every movement of an order or purchase order used the same reference. Found while testing hybrid Phase 3 (#370). | Fix (code only, no migration): sale consumption is summed into one movement per stock item per order with reference `ORDER:SKU`; purchase order receipts get a reference per movement; both carry `sourceId`, which the inventory ledger uses as `source_id`, so reports still group by order. Tests: `src/server/recipe-stock-consumption.test.ts` (fail before, pass after). Production had no recipe stock or stock movements on 2026-12-19 (read-only check), so no stored data needs changing. |

Add observed vs expected, reproducible steps, scope, severity, evidence, issue/PR and status. Never mark an issue resolved solely from a merge or a mock.

### KI-001 follow-up, 2026-12-13, high, reopened

At c72947e767ad89f80851e12f50cf5d96321a64a8, review of
`src/routes/menu-import.tsx` lines 316, 592 and 614 found a VALIDATED status
could lose interrupted commit confirmation, a late publication could erase newer
recovery state, and permanent rejection could retry as a transient inspection
failure. Affected: catalogue imports after interruption. Expected: retain only
the exact confirmed request across temporary errors, never clear a newer import
and require fresh review on expiry/catalogue changes. Existing green CI missed
these cases. Blocker: revised browser regressions, fresh CI, review resolution
and exact-candidate approval on [#290](https://github.com/Xmanuel01/seramet-connect/pull/290).
Track via #289/#292; verify all three cases and reject duplicate publication.

Update: #290 at a78e3b10a7c134e7380a6fbfc0ccc1fa0cf00eef addresses all three
findings. Eight local menu-import browser cases passed, including stale confirmation,
transient retry and newer-state preservation. Three review threads resolved.
[Browser](https://github.com/Xmanuel01/seramet-connect/actions/runs/49094487288),
[menu PostgreSQL](https://github.com/Xmanuel01/seramet-connect/actions/runs/49094487286)
and [CI](https://github.com/Xmanuel01/seramet-connect/actions/runs/49094487381) passed.
Still open until remaining release gates and live verification.

10:14 UTC: #290 merged to 268fb9e4. Post-merge CI passed, native release failed
before promotion with R2 error 10136. See [infrastructure blocker and acceptance](PRP_CLOUDFLARE_EVIDENCE.md).
KI-001 is not verified on production. #291 validation now passes on 1c48ad02.

## Audit outside marketplace | 2026-12-14

Baseline `1f326aa`; tracking [#306](https://github.com/Xmanuel01/seramet-connect/issues/306). Verified in code, not yet fixed.

- **HC-306-receivables-from** (Medium, Fixed in candidate): Receivables and Payables ignored the "From" date. Owner decision (2026-12-14): these are balance reports on one date. The "From" box is gone and the date reads "As of"; the server already reports as of that date.
- **HC-306-notification-state** (Medium, Open): Notification read and mute state in `AppShell` is component state and is lost on navigation. Needs a per-user persisted table or setting. Acceptance: muted category stays muted after reload.
- **HC-306-approvals** (Medium, Open): The approvals page lists items with no approve or reject action, and its Inventory tile also counts procurement approvals.
- **HC-306-settings-links** (Medium, Open): Setup tiles in `settings-navigation.ts` (Taxes redirect, Chart of accounts, Approval limits and routing, Payroll, WhatsApp, Complaint SLAs) lead to features that do not exist yet. Hide them or build the features.
- **HC-306-period-close** (Medium, Open): Period close "Finalize" is always disabled and the fiscal calendar is not used.
- **HC-306-bank-import** (Medium, Open): Bank statement import posts to the first bank account (`payment-control.tsx` ~L388) instead of letting the user choose.
- **HC-306-privacy-export** (Low, Open): Privacy export cannot be downloaded from the UI.
- **HC-306-misc** (Low, Review): Enterprise Finance tab duplicates Overview; feedback NPS computed from a capped page; raw branch ids shown in some selects and a purchase-unit UUID on item detail.

### FIN-305, 2026-12-14: full day of sales could not close (fixed in #305, not deployed)

Found at 1f326aa by running a whole trading day through the server mutation path
(`src/server/full-day-of-sales.test.ts`).

- **Refund dead end (high).** `requestRefund`/`approveRefund` left legacy refunds at
  APPROVED and nothing set COMPLETED (`src/lib/transaction-engine.ts`). `closeBusinessDay`
  rejects any REQUESTED/APPROVED refund in the branch regardless of date, so one approved
  refund blocked every later close; the cash never left the drawer. #305 adds
  `payOutRefund` (`src/payments/refund-payout.ts`). Acceptance: approve a cash refund,
  close is refused naming the refund, pay out, drawer expected cash drops, close succeeds
  with `refundsMinor` equal to the refund and zero variance.
- **Two cashiers, supervisor-led close (high).** Since #301 each cashier can open a drawer
  and cash goes to their own drawer, but supervisor mode refused more than one open drawer
  and `closeCashierShift` refused in that mode, with no UI to end one drawer. #305 lets a
  supervisor end one cashier's shift. Acceptance: two open drawers, close refused, supervisor
  ends one shift, close succeeds with both drawers in the report.

Still open, not fixed in #305:

- **FIN-305a, medium: non-cash refunds cannot be requested.** Settled M-Pesa and card
  payments keep `settlementStatus: PENDING`; `refundableReceiptMinor`
  (`src/payments/refund-eligibility.ts`) only counts SETTLED/NOT_REQUIRED, so the refundable
  amount is zero. Needs an owner decision on when non-cash money is refundable. The payout
  step already requires a reversal reference for these methods.
- **FIN-305b, low: day snapshot journal shows each sale twice.** `projectFinancialLifecycle`
  sums `journalEntries` and `paymentOperations.journals`; `settleInvoice` writes both.
  Headline totals and tenders are unaffected. Decide which journal the report should show.
- **FIN-305c, low: browser journey not re-run.** `tests/journey/full-day.spec.ts` was not run
  for #305 (no browser in the environment). Run it on CI before release.

### FIN-305d: merged and split bills left orders unpaid; item voids on an invoice were refused

- **Merge:** paying a merged bill only marked the first order as paid. The other order stayed "bill requested", so the business day could not close (`OPEN_ORDER`).
- **Split:** paying the first part of a split bill marked the whole order as paid while the other part was still unpaid.
- **Item void on an issued invoice:** the ledger refuses to change the amounts of a posted invoice, so voiding some items on an unpaid invoice failed with "Posted invoice amounts cannot change". Now the invoice is voided (its posting is reversed) and a corrected invoice is issued, on the same business date, for the items left (`replacesBillId`).
- **Dates:** the server already files sales made after midnight under the trading day until the branch cutoff (4 AM in Nairobi). The Invoices page now shows when each invoice was issued, in the branch's time zone. Printed and emailed invoices use the restaurant's calendar date, not the UTC date.
- Fixed in #305 with server-level tests in `src/server/full-day-of-sales.test.ts`. Not deployed.

### KI-330-RECEIPT-LOGO-RASTER, 2026-12-15, high, fixed in branch / not released

Module: printing (`printing-core`, `local-print-bridge`, `src/server/printing-api.ts`).
Inspected at a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff. Tracking [#330](https://github.com/Xmanuel01/seramet-connect/issues/330).

- **Observed:** a logo saved on Printers & devices prints on text-mode printers
  only. On image-mode (`RASTER_ESC_POS`) printers the server sends the typeset
  v3 document and drops the logo ([printing-api.ts L1139–1144](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/server/printing-api.ts#L1139-L1144));
  the shared validator refused a logo on any v3 job
  ([thermal-layout.mjs L150](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/printing-core/thermal-layout.mjs#L150)).
  The Printers page still said bridge 3.5.0 prints the logo
  ([ReceiptLogoPanel.tsx L195](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/components/app/ReceiptLogoPanel.tsx#L195)).
- **Expected:** the effective branch/company logo prints centred above the
  header of bills, receipts and invoices on every printer mode; never on KOT/BOT.
- **Fix (this branch):** the logo is drawn into the typeset bitmap above the
  header (`withLogo`, new `image` rich block) by the bridge and by on-screen
  previews from the same renderer; it is capped at 384 dots on 80mm and 256 on
  58mm (aspect kept). The composed bitmap is size-checked against each printer
  profile; if it does not fit, the server drops only the logo and the document
  still prints. Bridge 3.6.0 reports `features: ["RICH_LOGO"]` on `/health`;
  the POS forwards it and the server only attaches a v3 logo for such bridges,
  so 3.5.0 and older bridges keep printing (without the logo) instead of
  rejecting the job. `rich.test.mjs` was not run by CI or the bridge release
  workflow; both now run it.
- **Evidence:** `node --test` bridge suites 45/45 (incl. new v3 logo, 58mm
  scaling, size-limit and validation cases decoded from printer bytes);
  `npm test` 212 files / 2089 tests; typecheck and lint clean. The new server
  regression test fails against the old gate and passes with the fix.
- **Still open:** bridge 3.6.0 must be published and installed on each till
  PC (PRR-330-BRIDGE-ROLLOUT); physical 58mm/80mm image-mode acceptance not
  done. Do not mark resolved until both are evidenced.

### KI-330-PRINTERS-PAGE-CRASH, 2026-12-15, high, merged / production acceptance pending

Observed (owner, production `pos.seramet.co.ke/seramet-printers`, browser
console): `DISPATCH and CASHIER are both set to print BAR tickets. In Printers &
devices, edit one so only one printer prints BAR.` thrown from
`SerametPrintService.resolvePrinter` via `createProductionTicketJobs`, called
inside a `useMemo` that builds the ticket previews while
`src/routes/seramet-printers.tsx` renders (lines 331-348 at a0cd16d, unchanged on
main 596f564). The root error boundary replaced the whole page, so the conflict
could not be fixed from the page that reports it.

- **Fix:** previews (and the Test buttons) catch the error; the page shows
  "Printer setup needs fixing: ..." as an alert and stays usable. The
  conflict check itself is unchanged: an ambiguous BAR route still refuses to
  print (the POS already surfaces it on send rather than crashing).
- **Evidence:** new browser test in `tests/e2e/printing-admin.spec.ts`
  ("two printers claiming the same station ...") recreates DISPATCH and
  CASHIER both on BAR; it fails without the fix (page crash) and passes with it.
- **Released path:** the page fix reached main through #331 (merge commit
  c4cabf9, 2026-12-15). Whether the live Worker serves that build is not
  verified from this session (production host not reachable here, and
  production was reporting DATABASE_UNAVAILABLE at the time).
- **Owner decision, 2026-12-15:** saving a printer whose station another
  enabled printer already prints shows a warning with an option to proceed
  ("Save anyway"), not a hard block. Implemented in #340
  (`stationConflicts` in `src/printing/printer-configuration.ts`, form in
  `src/components/app/PrinterAdministration.tsx`); unit test
  `src/printing/printer-station-conflicts.test.ts` and the browser test above
  now also cover the warning, Go back and Save anyway. The server save API
  still accepts the shared station by design of that decision, and ticket
  routing still refuses to print a station two printers claim.
- **Open (owner action):** remove BAR from DISPATCH or CASHIER in production;
  the page alert stays until then. Acceptance: Printers page loads without the
  alert and a BAR ticket prints on the chosen printer.
- **Follow-up, 2026-12-17 (branch `fix/page-error-boundary`, not released):**
  only the root route had an error boundary, so any page error replaced the whole
  app, navigation included. The router now has a default error component
  (`src/components/app/PageError.tsx`): a failing page shows its message inside
  the app's navigation, and the rest of Seramet keeps working. Guest and sign-in
  pages show it on its own. A page from an older deploy still goes to the root
  boundary, which checks for a new version and asks before refreshing.
  Test: `src/components/app/PageError.test.ts`.

### KI-330-SLIP-DETAILS, 2026-12-15, medium, implemented in branch / not released

Module: `src/printing/documents` (approved bill/invoice/receipt, text and
typeset forms), `src/lib/seramet-print-service.ts`, `src/lib/print-order-adapter.ts`.
Owner chose, from real data only: order details, served by / cashier, footer
message, item count and VAT detail, plus more spacing.

- **Done:** ORDER, TYPE, TABLE, SERVED BY (only when different from the
  cashier), CASHIER (honours the template's Show cashier switch) under the
  document number; "TOTAL EXCL.
  VAT" with the VAT row under the grand total when prices include VAT (total
  less recorded tax, cents arithmetic in the print service); the template
  footer message (falling back to the business footer), skipped when it only
  repeats "THANK YOU FOR YOUR BUSINESS"; extra section spacing built only from
  existing gap/padding blocks, so 3.5.0 bridges render the same pixels. Adapter
  stand-ins ("Branch Operator", "Configured channel") never print. Bills now
  take the waiter from the linked order rather than the first cashier.
- **Evidence:** reference 80mm receipt 969 -> 1148 dots tall, 58mm 893 -> 1040;
  invoice 836 -> 1029 and 712 -> 867. Golden hashes updated for invoice and
  receipt only (KOT/BOT unchanged); previews in `docs/print-previews/approved`.
  New tests in `approved.test.ts`; `npm test` 212 files / 2093 tests passed.
- **Not done:** number of guests (covers) is not printed because there is no
  authoritative field ([TD-006](TECHNICAL_DEBT.md)).
  Physical print check on 58mm and 80mm outstanding.
- **Owner review, 2026-12-15 (after viewing previews):**
  - Title: bills and invoices both print "INVOICE" (a brief "BILL" title was
    reverted).
  - The "ITEMS: n items / n lines" count under the item table was removed from
    bills, invoices and receipts, text and image forms; a test now asserts it is
    absent.
  - Reference samples: the receipt is now the paid receipt of the same order as
    the invoice, so both previews show the same item table (the layouts were
    already shared: `itemsTable` / `approvedItemsTable`).
  - Bold and large titles on text-mode (ESC/POS text) printers: bold was gated
    by the per-printer "Bold heading" (`emphasis`) setting, which defaulted to
    off (`printer-configuration.ts` and `PrinterAdministration.tsx` `blank()`),
    and the bridge's heading list missed PAY WITH M-PESA, the item table header,
    BALANCE DUE, TABLE, the document number and field labels. Bridge 3.6.0 now
    bolds those, prints INVOICE / BILL / TAX INVOICE / RECEIPT / KITCHEN ORDER /
    BAR ORDER at double size (GS ! 0x11, re-centred within the paper width) and
    new printers default to bold on. **Printers already saved with bold off keep
    it off**: an administrator must tick "Bold headings and large titles" in
    each printer's settings. Image-mode printers already print bold fonts and
    the largest title size available in the embedded atlases; a larger
    image-mode title needs DejaVu Sans Condensed, which was not installed in the
    build environment, to regenerate `printing-core/fonts/rich-fonts.mjs`.
  - Open: the owner mentioned that "subcategories" had been placed previously.
    No printing code at a0cd16d or on this branch groups or prints item
    subcategories (only `category` is carried, unprinted, in
    `seramet-print-service.ts`), and nothing related was removed; needs the
    owner to confirm what was meant before any change.

### KI-003 follow-up, 2026-12-14, high, fix in review

**2026-12-20 recheck, high, still blocked on sandbox proof** ([#380](https://github.com/Xmanuel01/seramet-connect/issues/380), branch `fix/marketplace-mpesa-day-close` at base `2b24ae6c`, also KI-335-uber-order-contract).
Read-only counts on the linked deployment: three configured and three disabled Uber sandbox connections; the configured set had three mapped stores, no item/modifier mappings, four dead-lettered creates, four processed cancellations and one successful rejection job.
This is historical evidence, not a new test. No events were replayed. No production Uber app secret names were observed in the Worker secret list; sandbox names are present, not proof of valid credentials.
The store policy now permits manager review and explicit selection of the Eats POS decision endpoints. Existing connections retain their API until deliberately changed. Confirm approved scopes, webhook key and version, map an isolated store's menu, then verify fresh accept/deny/cancel and closing per [PRR-380](PRODUCTION_READINESS.md#prr-380-provider-acceptance). No live activation.

#### KI-380-payments-and-delivery

2026-12-20, high, candidate in review; external acceptance blocked. Owner: Xmanuel01, [#380](https://github.com/Xmanuel01/seramet-connect/issues/380), [#289](https://github.com/Xmanuel01/seramet-connect/issues/289). Base `2b24ae6c`: `src/server/settings-configuration-service.ts:221` did not persist provider linkage on new methods. `src/integrations/payments/daraja/adapter.ts:328` substituted checkout IDs for receipts; `src/integrations/runtime/integration-runtime.ts:733,2913` queried across branches and could leave a prompt open if a till notification came first. Risk: wrong payment evidence or blocked close. The branch adds authorized setup, scoped queries, validation, reciprocal receipt matching and closing evidence. No Daraja or Glovo connections were present in the aggregate read. Neither can be signed off without approved test credentials, webhook delivery and independent reconciliation. See PRR-380 for acceptance steps. The transaction reader here is Daraja C2B/STK, not phone SMS access. No automatic retry of uncertain financial actions.

#### Earlier evidence

Read-only production diagnostics (Supabase `provider_events`,
`integration_dead_letters`, `integration_outbox`, `provider_mappings`) on
2026-12-14, code inspected at 1f326aa. The only marketplace in use is the Uber
Eats sandbox connection for Test Store 03. Four of four ORDER_CREATED events
(2026-11-29 to 2026-11-30) were dead-lettered and no marketplace order reached
`orders`:

1. Subtotal mismatch (item prices sent as objects). Fixed by 85d2b1d, deployed.
2. Total mismatch (fee taxes, tips, promotions). Fixed by 3f6f2b7, deployed.
3. Total mismatch (delivery fee counted twice inside `total_fee`). Fixed by 15ef2a4, deployed.
4. "Order contains unmapped items or modifiers and was rejected": the connection
   has no ITEM or MODIFIER mappings (menu never published to the Uber store) and
   no unmapped-item policy, so the AUTO_REJECT default rejected it to Uber.

All four orders were cancelled by Uber about 11 minutes later, so replaying them
would create nothing. No events since 2026-11-30.

Further defects found in review and fixed on `fix/marketplace-dead-letters`:
a redelivery after a temporary failure was answered as a duplicate forever and
nothing retried inbound RETRY_PENDING events (orders silently lost); replay of an
Uber notification did not refetch the order and never resolved the dead letter;
Uber menu publish used the product id while the stored item mapping used the SKU,
so orders on a published menu would be unmapped; Uber `external_data` was never
used; and an auto-accept policy dead-lettered orders that needed staff review
instead of holding them. Inbound order events now retry with backoff (30 s, 1, 2,
4 minutes, max 5 attempts) through redelivery or the minute recovery job.

Still required to go live: owner-approved deploy, then publish the menu to the
Uber store (or set the unmapped-item policy to manager review) and place a fresh
sandbox order end to end.

Owner: Xmanuel01. PR: [#304](https://github.com/Xmanuel01/seramet-connect/pull/304).
Affected code: `src/integrations/runtime/integration-runtime.ts` (`handleWebhook`,
`runInboundEvent`, `failInboundAttempt`, `reclaimInboundEvent`,
`processDueInboundRetries`, `replayEvent`, `mapItems`, `deadLetterEvent`),
`src/integrations/runtime/integration-repository.ts` (`replaceIdempotency`,
`listInboundRecoveryEvents`), `src/server/workers.ts` (INTEGRATION_OUTBOX_RECOVERY),
`src/integrations/delivery/uber-eats/adapter.ts` (`normalizeUberItem`, `serializeUberMenu`).
Acceptance tests: "Marketplace order delivery hardening" in
`src/integrations/pass-2-integration-engine.test.ts` and the Uber `external_data`
case in `src/integrations/pass-3-provider-contracts.test.ts`.

Review of 527fa2c (Sourcery) found further cases, addressed in the next commit:
a redelivery before the backoff used up attempts; a stale attempt could release or
overwrite a newer attempt's claim; a claim saved without its event was answered as a
duplicate forever; RECEIVED/PROCESSING events from a stopped worker were never swept;
the sweep read only the newest 500 events; setup failures in the sweep retried
forever; a catalog outage rejected valid orders; a health write failure marked a
processed order for retry; the dead letter was written after the terminal status;
replay of an update on an imported order was skipped and left its dead letter open;
Retry-After was capped at 10 minutes; and the sweep query matched `replayOf` anywhere
in the payload. A second POS order for one marketplace order is still prevented by
the unique index `uq_authoritative_marketplace_external_order` (confirmed present in
production on 2026-12-14); the claim lease is now 5 minutes.

### Uber Eats audit, 2026-12-15 | issue [#335](https://github.com/Xmanuel01/seramet-connect/issues/335)

Inspected at `a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff`. Verified facts unless marked otherwise.

- **KI-335-uber-menu-modifiers** (high, fix on branch, not deployed). [marketplace-service.ts L112, L145](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/marketplace/marketplace-service.ts#L112) sent every item with `modifierGroupIds: []` and no groups, although `menu_catalog_items.payload_json.modifierGroups` holds them (read by the guest menu). Expected: app menus carry the same required/optional choices. Branch: shared parser `src/lib/menu-modifier-groups.ts`, catalogue reader reads `payload_json`, builder exports groups and refuses inconsistent shared ids. Tests: `menu-modifiers.test.ts`. Remaining: inbound orders still need MODIFIER mappings (manual, like items) before acceptance; first publish must be previewed because Uber's full menu PUT replaces the live menu.
- **KI-335-uber-fulfilment-resolved** (medium, fix on branch, not deployed). `order.fulfillment_issues.resolved` mapped to UNKNOWN. Branch maps it to ORDER_UPDATED (fetch order, apply through `processIncomingOrderUpdate`) and adds the `ORDER_MODIFICATIONS` capability. Acceptance: sandbox resolution flow updates the held order without duplicating kitchen tickets.
- **KI-335-uber-order-contract** (P0, open, blocked on Uber). [adapter.ts accept/deny/cancel](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/delivery/uber-eats/adapter.ts) post to `/v1/delivery/order/{id}/accept|deny|cancel` with `ready_for_pickup_time`, `deny_reason`. Current public docs: `POST /v1/eats/orders/{id}/accept_pos_order` and `/deny_pos_order`, `POST /v1/eats/orders/{id}/cancel`. Hypothesis: older or partner-specific API family. Next step: owner obtains Uber's written API/version profile for the app; then migrate or document. Acceptance: accept, deny and cancel succeed on an Uber test store.
- **KI-335-uber-webhook-secret** (P0/P1, open, owner decision). [adapter.ts verifyUberWebhook](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/delivery/uber-eats/adapter.ts) prefers `webhookSigningSecret` over `clientSecret`; Uber Eats documents the client secret as the HMAC key (Uber Direct uses a separate signing key). If the values differ, every genuine webhook fails. Next step: owner confirms the staging/production values match or removes the extra secret. Acceptance: signed sandbox webhook verifies.

### KI-342-menu-import-scanner, 2026-12-15, high | issue [#342](https://github.com/Xmanuel01/seramet-connect/issues/342)

Observed: menu uploads on production stay on "Checking…" and never reach a preview.
Expected: the file is scanned, read and previewed within a minute, or a clear reason is shown.

Verified at main `90907ac` with read-only production queries:

- `SETUP_IMPORT_PREPARE` jobs created 11:58 and 14:10 UTC ended `DEAD_LETTER` with
  `last_error = ENGINE_UNAVAILABLE` about 6 minutes later (three scan attempts).
  `file_import_state_events` shows `SCAN_FAILED` from `seramet-clamav-production`.
- The last clean scan was 2026-11-27 (ClamAV 1.4.6). `scanner-worker/` and
  `src/server/scanner-container-runtime.ts` are unchanged since 2026-11-09, so the cause is
  outside the code.

**KI-342-app (fixed in the PR for #342, not deployed):**

- `src/onboarding/use-setup-centre.ts` stopped waiting after about 2 minutes, before the scan
  retries finish, with a message that read like an error. It now waits up to 8 minutes.
- `queueImportPreparation` in `src/onboarding/onboarding-service.ts` returned the failed job
  for a re-upload of the same file, so that file could never be retried. A failed attempt now
  starts a new one; a matching request still resolves to the running attempt, and a different
  request still cannot reuse the identity.
- The failure message now says when the security scan could not run, or flagged the file.
- Acceptance: `pass-8-commercial-productization.test.ts` cases "starts a new attempt when the
  same file is uploaded after its security scan failed" and "explains why a file could not be
  prepared"; on production, a re-upload after a scanner failure starts a new job.

**KI-342-scanner (open, owner action):** why the ClamAV container cannot answer is not
verified. Container logs were not available to this session. Hypotheses, unverified:
Cloudflare Containers need the Workers Paid plan and the account currently gets Free-plan
limits (see PRR-312); or the container start (signature update plus load on 1/2 vCPU) now
exceeds the 85 s request window and the 180 s readiness loop in `scanner-worker/start.sh`.
Next step: in the Cloudflare dashboard, open Containers → `seramet-file-scanner-production`
and read the instance logs and the account plan. Acceptance: one menu upload on production
reaches `SCANNED_CLEAN` and `STAGED`. No upload works until this is resolved.

### KI-344-MANUAL-ITEM-BLANK-PRICE, 2026-12-15, high, fixed in branch / not deployed

- Module: Setup → Add menu item (`src/components/app/ManualMenuItemDialog.tsx`, `src/onboarding/schemas.ts` `manualMenuItemRequestSchema`). Inspected at c4cabf9.
- Observed: owner at Mona Swahili Restaurant, Ngong could not save "Beef Pilau" (KES 900, Kitchen); the dialog showed `branchPrice: Invalid string: must match pattern /^\d+(?:\.\d{1,3})?$/; onlinePrice: ...`. Expected: blank optional prices mean "no override" and the item saves.
- Root cause: the dialog always sends `branchPrice: ""` and `onlinePrice: ""`; the server schema applied the money regex to the empty string. The client check (`createManualMenuCsv`) already allowed blank, so "Validate item" passed and only Save failed. Every manual item without both overrides was blocked.
- Fix: `optionalMoneyString` accepts blank or a valid non-negative amount; malformed and negative values are still rejected. The service already maps blank to no override (`?? ""`).
- Evidence: new cases in `src/onboarding/manual-menu-item.test.ts`; `vitest run src/onboarding` (10 files, 123 tests), `tsc --noEmit`, eslint and prettier passed locally on the branch.
- Next step: CI on the PR, then release under existing controls. Acceptance: on production, save a manual item with both optional prices blank, and confirm a malformed price is still rejected.

### KI-289-353-retry and KI-289-353-images — 2026-12-18

Owner: POS and menu maintainers, #289 / #353. Review of 852a5eae found two release issues.

- P1, src/hooks/use-transaction-engine.ts:628. An uncertain kitchen submission could stay on a stale revision after unrelated changes. The candidate permits one same-key retry on an explicit, newer CONFLICT snapshot with unchanged targets and scope. Verify unchanged payload, line IDs and key, and no replay after a scope change or duplicate rejection.
- P2, src/routes/menu-images.tsx:202. All Branches sent an empty branch without the ALL scope header, causing a 403 for owners. The candidate sends the selected scope and refreshes headers on scope changes. Verify authorized branch switching and rejection of unauthorized ALL access.

### SEC-358-ANY-DEVICE-PIN, 2026-12-18, high, implemented in PR #358 / not released

- Module: staff PIN sign-in (`src/server/pos-auth-service.ts` `loginEmployee`, `anyDeviceSignIn`, `authenticatePosSession`, `completeTemporaryPin`; `src/server/identity-device-api.ts` employee login route; `src/routes/pos-login.tsx`). Inspected at a74be4c.
- Observed: the owner's staff could not sign in on a phone or computer that isn't an enrolled till; the screen showed "This phone or computer isn't set up as a till yet, so staff PINs don't work on it." The owner wants anyone with a login to sign in on any device.
- Cause: by design since the identity hardening pass, PIN sign-in needed an active till credential, and `pos_sessions.device_id` was `NOT NULL`.
- Change: without a till, sign-in finds the employee by email or code across businesses, uses the main (or only) branch, and creates a session with no device. Migration 0046 makes `pos_sessions.device_id` nullable and adds lookup indexes. Selling, payments and cash on such a session stay blocked by the staff device policy, including for owners using only a PIN. The owner exemption requires full account authentication.
- Trade-off: PINs can now be tried from the internet. Lockout and new per-network and per-identifier caps carry the protection; see the threat model.
- Release: consolidated in #359. Preserve the applied #315 migrations 0044/0045. Only migration 0046 is pending; require separate production approval and coordinated promotion.
- Evidence: `src/server/staff-sign-in-any-device.test.ts` (8 tests), migration compiler tests, updated e2e sign-in tests; full `vitest run` (229 files, 2246 tests), `tsc`, eslint passed locally; `npm run migrate:postgres` applied 0001 to 0044 on a fresh Postgres 16 and a sign-in without a till was checked against it.
- Acceptance: on production after release, a staff member signs in with email or code and PIN on a phone that isn't a till and lands on attendance; the same person on the enrolled till can still sell; five wrong PINs lock the account.

### BRANCH-364-ADD-FORM-HIDDEN, 2026-12-19, high, fixed in PR #364 / not released

- Module: `src/routes/seramet-setup.tsx` (Branches section), `src/onboarding/onboarding-service.ts` `createBranch` and `listBrandsAndBranches`, `src/routes/register.tsx`. Inspected at ea2630b8.
- Observed (owner, 19 Dec): adding a branch was messy; afterwards the app showed two brands but the branch selector showed one branch.
- Cause: the setup page showed "Finish setting up your first branch before adding another" while the first branch was not `ACTIVE`. A branch becomes `ACTIVE` only when the whole business moves to go-live `LIVE` (`setGoLiveState`). The server only requires guided onboarding to be complete. On production every restaurant is still in go-live `SETUP`, so no restaurant could add a branch. The "Create brand" form next to it worked, and registration was the only other visible way to add a location. Also: `createBranch` refused an owner whose request wasn't in all-branch scope, and the branch selector only learned about a new branch on the next page load.
- Production evidence (read-only, 19 Dec): `branch_creation_attempts` has no rows; the Ngong business was registered on 15 Dec, and "Mona Swahili Restaurant, Westlands" was saved as a brand twice in it at 16:42 UTC.
- Fix: one server rule (`branchCreationBlocker`) drives both the form and the command; brand optional when the business has one; tenant-wide authority accepted without the all-branch header; creator gets access; the page reloads access after adding; brand creation moved behind "Add another brand"; registration says another location is a branch.
- Evidence: tests in `src/server/identity-device-branch-hardening.test.ts` and `src/onboarding/branch-creation.test.ts`. Not run locally; CI on PR #364.
- Acceptance: in a restaurant with onboarding complete but not live, Setup › Branches shows "Add a branch"; adding one keeps a single business and brand, and the new branch is in the branch selector without reloading.

### BRANCH-364-MONA-SEPARATE-BUSINESS, 2026-12-19, high, open, owner decision

- Facts (read-only, 19 Dec): Westlands business `17e9baba…` (registered 5 Nov, 1 user, 6 orders, last order 28 Nov, 3 provider connections including the Uber Eats sandbox). Ngong business `b06dee43…` (registered 15 Dec, 4 users including 3 staff with PINs, 7 orders, last order 17 Dec, 3 invoices, 2 payments, 8 journal entries, a cash drawer session, a payroll run and a staff advance). Both have the same 343-item menu. The Ngong business also holds an unused brand "Mona Swahili Restaurant, Westlands".
- Not done: moving rows between businesses would rewrite financial records, document numbers and staff identities across about 80 tables; it is not attempted.
- Proposed plan (needs the owner's yes, not run): after #364 is released, keep the Ngong business as Mona's business; turn off the unused "Westlands" brand; add Westlands as a branch there from Setup › Branches; assign staff, devices, menu availability and reconnect Uber Eats for that branch; keep the old Westlands business for its November records, export them, then deactivate it once the owner confirms.
- 19 Dec 05:36 UTC, owner's yes (Manuel, 05:35 UTC: keep Ngong, switch off the old Westlands test business): set `tenants.active=0` for `17e9baba…` (slug `mona-swahili-restaurant`). Its rows are kept; background jobs and sign-in skip inactive businesses. Undo: set `active=1`. Its 3 provider connections were already DISABLED and it had no live sessions or activity since 28 Nov.
- 20 Dec 06:27 UTC, owner's ask (Manuel, 06:25 UTC: delete it to create afresh): deleted the unused brand `brand-mona-swahili-westlands` in `b06dee43…`, with its enterprise node and closure rows. No branch, customer, profile or policy referenced it; its 2 audit events are kept. The business now has one brand.
- Still to do: add Westlands as a branch of `b06dee43…` after #364 is released (owner wants it in use from 21 Dec).
- Acceptance: one business with two branches in the branch selector; Westlands sales and Ngong sales report under one business.

### SEC-364-ORPHANED-OWNER-LOGIN, 2026-12-19, medium, open, owner decision

- Facts (read-only, 19 Dec): the Westlands owner's `identity_accounts` row points to a Supabase Auth user that no longer exists. On 15 Dec a new Supabase Auth user was created with the same verified email; `/api/seramet/public/auth/status` lists restaurants by provider subject, found none and sent the owner to register a new restaurant. Why the first auth user is gone was not found (auth audit log has no entries for it).
- Risk if changed: linking a sign-in to an existing business by email alone would let anyone who controls that email take over the business. Any re-link needs a deliberate, audited owner step.
- Next step: owner decides whether the old Westlands business needs to be reachable at all (see BRANCH-364-MONA-SEPARATE-BUSINESS). If yes, design an audited re-link for a verified email whose old identity is deleted.

### KI-367-NARROW — Four narrow-phone routes overflow

- Date: 2026-12-19; priority P1 mobile UX; owner mobile workstream [#367](https://github.com/Xmanuel01/seramet-connect/issues/367).
- Verified on `890b8288`, [browser run 50474101136](https://github.com/Xmanuel01/seramet-connect/actions/runs/50474101136): `/general-ledger`, `/daily-sales-journal` (redirect), `/seramet-printers`, and `/settings` exceed document or main width at 320px; 104 other addresses passed all checked widths. The log did not identify offending elements.
- Candidate remediation: constrain implicit grid columns and form minimum widths, ledger account selector, settings nav grid and printer controls/previews in `src/styles.css`, `src/finance/FinancialReports.tsx`, `src/routes/settings.tsx`, `src/routes/seramet-printers.tsx` and printing form components. Added failure element geometry diagnostic. Status: fix proposed in PR #368, exact-head CI pending; do not mark fixed until all four pass.

### KI-367-WORKER-FIXTURE — Foreign-key errors in disposable browser run

- Date: 2026-12-19; priority P1 investigation; owner backend workstream [#367](https://github.com/Xmanuel01/seramet-connect/issues/367). Verified in [browser run 50474101136](https://github.com/Xmanuel01/seramet-connect/actions/runs/50474101136) at `890b8288`: development worker jobs repeatedly reported SQLite FOREIGN KEY constraint failed during the full disposable suite. The logs alone do not demonstrate a production regression or identify the underlying relation.
- Status open, no production data or transaction edits in mobile PR. Investigate job payload and seed/foreign-key relation in a disposable fixture, verify exact failing command and retry behavior, rectify root cause in the appropriate backend scope, and demonstrate clean job execution in CI before promotion.

- 2026-12-20 follow-up (candidate `6d910142e98ab2e15c411812b8ad7023a5767b7b`): reproduced independently in the existing Pass 7 payroll/attendance test by using a valid `users.id` absent from the legacy `employees` table. `calculateStaff` reads modern `employee_attendance_sessions.user_id`, but the old `daily_staff_metrics.employee_id` FK references `employees`. The resulting insert rolls back the entire branch metrics batch at `recalculateBranch`. Existing test had seeded a legacy employee with the same ID, masking this case. Candidate remediation: additive migration 0047, separate user-backed metrics read model with tenant-scoped FK and RLS; read both models in management and intelligence, preserve legacy data, distinguish identity namespaces. Actual worker regression verifies first-attempt success and duplicate acknowledgement on SQLite and embedded PostgreSQL. This establishes one concrete cause, not that every historical log entry had the same cause. Full exact-head browser runs must have no unexplained worker FK failures before closure. No production migration, job replay or release authorized.
