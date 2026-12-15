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
