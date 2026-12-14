# Known issues and evidence

| ID     | Status                                            | Description                                                                                                                 | Evidence / next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------ | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KI-001 | Candidate validated, not deployed                 | Historical CI dependency audit, inventory fixture and interrupted menu-import browser failures.                             | [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); candidate-specific six checks passed on c72947e. Main-based docs PR #291 head 735690b5 failed dependency audit on 13 Dec ([CI run](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208)); cross-spawn critical/high and minimatch moderate findings, downstream checks skipped. Resolve using the separately approved stabilisation candidate, then validate exact release SHA. Do not claim production resolution. |
| KI-002 | Baseline identity verified; UI acceptance pending | Production at 88223c7a contains #280 unchanged in src/routes/marketplace.tsx. This does not include the new HC corrections. | [#280](https://github.com/Xmanuel01/seramet-connect/pull/280), [release gate](PRODUCTION_READINESS.md), [Worker evidence](PRP_CLOUDFLARE_EVIDENCE.md).                                                                                                                                                                                                                                                                                                                                                                                                                |
| KI-003 | Reported; needs reproduction                      | Owner reported marketplace integration/order-entry complexity and prior missing Uber Eats orders/connection.                | Reproduce against authorized branch and redacted diagnostics; separate UI discoverability from webhook/connection failures; do not replay live orders.                                                                                                                                                                                                                                                                                                                                                                                                                |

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

- **HC-306-receivables-from** (Medium, Open): Receivables and Payables reports ignore the "From" date; the server builds them as of the "To" date only (`src/finance/FinancialReports.tsx`, financial ledger service). Decide whether these are as-of reports (then hide "From") or period reports (then filter). Acceptance: a bill dated before "From" is excluded or the field is gone.
- **HC-306-notification-state** (Medium, Open): Notification read and mute state in `AppShell` is component state and is lost on navigation. Needs a per-user persisted table or setting. Acceptance: muted category stays muted after reload.
- **HC-306-approvals** (Medium, Open): The approvals page lists items with no approve or reject action, and its Inventory tile also counts procurement approvals.
- **HC-306-settings-links** (Medium, Open): Setup tiles in `settings-navigation.ts` (Taxes redirect, Chart of accounts, Approval limits and routing, Payroll, WhatsApp, Complaint SLAs) lead to features that do not exist yet. Hide them or build the features.
- **HC-306-period-close** (Medium, Open): Period close "Finalize" is always disabled and the fiscal calendar is not used.
- **HC-306-bank-import** (Medium, Open): Bank statement import posts to the first bank account (`payment-control.tsx` ~L388) instead of letting the user choose.
- **HC-306-privacy-export** (Low, Open): Privacy export cannot be downloaded from the UI.
- **HC-306-misc** (Low, Review): Enterprise Finance tab duplicates Overview; feedback NPS computed from a capped page; raw branch ids shown in some selects and a purchase-unit UUID on item detail.
