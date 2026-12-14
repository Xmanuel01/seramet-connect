# Known issues and evidence

| ID | Status | Description | Evidence / next step |
| --- | --- | --- | --- |
| KI-001 | Candidate validated, not deployed | Historical CI dependency audit, inventory fixture and interrupted menu-import browser failures. | [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); candidate-specific six checks passed on c72947e. Main-based docs PR #291 head 735690b5 failed dependency audit on 13 Dec ([CI run](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208)); cross-spawn critical/high and minimatch moderate findings, downstream checks skipped. Resolve using the separately approved stabilisation candidate, then validate exact release SHA. Do not claim production resolution. |
| KI-002 | Baseline identity verified; UI acceptance pending | Production at 88223c7a contains #280 unchanged in src/routes/marketplace.tsx. This does not include the new HC corrections. | [#280](https://github.com/Xmanuel01/seramet-connect/pull/280), [release gate](PRODUCTION_READINESS.md), [Worker evidence](PRP_CLOUDFLARE_EVIDENCE.md). |
| KI-003 | Reported; needs reproduction | Owner reported marketplace integration/order-entry complexity and prior missing Uber Eats orders/connection. | Reproduce against authorized branch and redacted diagnostics; separate UI discoverability from webhook/connection failures; do not replay live orders. |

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
