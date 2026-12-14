# Known issues and evidence

| ID | Status | Description | Evidence / next step |
| --- | --- | --- | --- |
| KI-001 | Candidate validated, not deployed | Historical CI dependency audit, inventory fixture and interrupted menu-import browser failures. | [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); candidate-specific six checks passed on c72947e. Main-based docs PR #291 head 735690b5 failed dependency audit on 13 Dec ([CI run](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208)); cross-spawn critical/high and minimatch moderate findings, downstream checks skipped. Resolve using the separately approved stabilisation candidate, then validate exact release SHA. Do not claim production resolution. |
| KI-002 | Baseline identity verified; UI acceptance pending | Production at 88223c7a contains #280 unchanged in src/routes/marketplace.tsx. This does not include the new HC corrections. | [#280](https://github.com/Xmanuel01/seramet-connect/pull/280), [release gate](PRODUCTION_READINESS.md), [Worker evidence](PRP_CLOUDFLARE_EVIDENCE.md). |
| KI-003 | Reproduced; fix in review, not deployed | Owner reported marketplace integration/order-entry complexity and prior missing Uber Eats orders/connection. | Root causes and fix in [KI-003 follow-up](#ki-003-follow-up-2026-12-14-high-fix-in-review) below. Do not replay live orders. |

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

### KI-003 follow-up, 2026-12-14, high, fix in review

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
