# Known issues and evidence

## KI-462-REFUND-APPROVAL-TEST: The refund approval browser test failed on main

- 2026-12-30, low, fixed in the implementing PR, not released. Owner: payments. Seen on `main` at `3fc7493e`.
- Cause: the test was out of date. Since refunds need a second person, "Approve selected" stays disabled for whoever asked for the refund, and the test used one person for both. The rule itself is right and unchanged, on the page and on the server.
- Fix: the test approves as a second person and checks that the first cannot and is told why. The app itself did not change.
- Still open: `tests/e2e/audit-corrections.spec.ts` is not one of the pull-request checks, so it can go out of date unnoticed again. Adding it costs about two minutes a run and needs its own seeded job.

## KI-460-DELIVERY-CUSTOMER-REUSE: Delivery customers had to be typed again on every order

- 2026-12-30, P2, fixed in [#460](https://github.com/Xmanuel01/seramet-connect/pull/460), live since 2026-12-30 12:50 EAT (approved `b3d61a39`, merge `3fc7493e`). Open: the acceptance check below. Owner: POS / CRM. Found on `main` at `a99040fe`. Requested by the owner.
- Cause: details were saved after an order only with a phone number, a failed save was silent, and the lookup was a separate button away from the delivery form. Verified read-only in production (one branch, 28 to 29 Dec): 2 of 13 delivery orders had a name and phone, and both were saved.
- Fix: typing a name or part of a phone in the delivery form suggests saved customers, and picking one fills in name, phone, address, door and delivery amount (`src/crm/delivery-autofill.ts`). A name with an address is now enough to save. The same name at the same address is the same customer until they have a phone. A blank door or amount keeps the saved one while the address is unchanged. A failed save, or a role that can't save, is shown.
- Also fixed: picking a second customer kept the first one's address; details typed over a picked customer were saved onto that customer; on a phone, a picked customer squeezed out the dish search.
- Left out on purpose: orders received from a delivery app, whose phone may be shared between customers.
- Open: a role needs Customers access to find or save customers, and the standard Cashier and Supervisor roles have none. Owner decision per restaurant. In a restaurant with several branches, a phone already saved at a branch the cashier can't see is refused and shown as not saved.
- Evidence: `delivery-details.test.ts`, `delivery-autofill.test.ts`, `tests/e2e/pos-delivery-customer.spec.ts`. Acceptance: on the live till, a repeat customer's second order is filled in from a search.

## KI-457-DELIVERIES-NOT-LISTED: Takeaways sent with a rider were missing from Deliveries, and nothing showed a total

- 2026-12-29, P2, fixed in [#457](https://github.com/Xmanuel01/seramet-connect/pull/457), live since 2026-12-30 02:24 EAT (approved `db0be027`, merge `1695e17e`). Open: the acceptance check below. Owner: delivery. Found on `main` at `4262e839`. Requested by the owner.
- Cause, read in the source: `src/routes/delivery.tsx` dropped every order on a dine-in, takeaway or kiosk channel, so a takeaway with a rider fee or address never appeared. The page also opened on an overview of six active orders, and it had no list by date and no total. End of day and Reports showed fees only, or nothing.
- Verified read-only in production: five takeaways with a rider fee, in two restaurants, were not listed.
- Also fixed: a hand-typed app order whose rider had taken the food still read "Ready for pickup" and stayed active. It now reads "Handed to rider" and counts as finished.
- Fix: `src/delivery/delivery-list.ts` decides what a delivery is and adds it up, for the Deliveries page, the end-of-day report, the closing PDF and Reports. Dates are order business dates. Totals are order totals with the delivery fee, paid or not, without held, cancelled and refunded orders. No sales, payment or ledger figure changed. Days closed before this keep their report as it was.
- A takeaway is a delivery when it has a fee, an address, a door number or a rider. With only a name or phone it counts as collected by the customer.
- Evidence: `delivery-list.test.ts`, `end-of-day.test.ts`, `daily-closing-report.test.ts`, `tests/e2e/channel-rider-delivery.spec.ts`.
- Acceptance: on the live system, one day's Deliveries, end-of-day and Reports totals agree.

## KI-455-POS-MENU-BLANK: On a phone, the menu on Point of sale and Kitchen shows nothing

- 2026-12-29, P1, fixed in the implementing PR, not released. Owner: app shell. Found on `main` at `4262e839`; not caused by #455.
- Observed (owner, iPhone): the menu button slid the page right and blurred it. No panel appeared and nothing closed it.
- Cause: `AppShell` left out the side panel, All modules and Settings sheets on `bare` pages, but kept their menu button.
- Fix: every page has them. A swipe from the edge still opens the panel only on ordinary pages.
- Evidence: `tests/e2e/pos-phone-navigation.spec.ts`. Acceptance: on the owner's phone the menu opens and closes on both pages.

## KI-455-POS-SESSION-CLASH: "The data changed during this operation" when a till sends requests together

- 2026-12-29, P1, fixed in the implementing PR, not released. Owner: access.
- Observed (owner, Point of sale): "Guest order review unavailable. The data changed during this operation. Reload and retry."
- Cause: every request from a PIN session stamps the same `pos_sessions` row (`authenticatePosSession`) in a serializable transaction. When several arrive together PostgreSQL refuses all but one. Production logs on 29 Dec show 40001 on that statement in the 12 newest cases read, some before #455 went live. Any till request could fail this way, not only guest orders.
- Fix: the stamp is a single statement, so requests wait their turn. The table has no triggers.
- Evidence: `scripts/verify-pos-postgres.ts` sends 12 requests at once, five times; it fails with this error on the old code. Acceptance: no 40001 on `UPDATE pos_sessions SET last_seen_at` in a day of production logs.

## KI-435-DELIVERY-PHONE-PRINT: Invoices and bills with a wrapped +254 phone number refuse to print

- 2026-12-28, P1, fixed in the implementing PR, not released. Owner: printing. Found on `main` at `f1ba00e5`.
- Observed (owner photo, Ngong): "Couldn't prepare this document for printing. Try again." for an unpaid order with a delivery address.
- Cause, reproduced with that invoice's data: "Deliver to" wraps so that a line starts with the customer's `+254...` number. `compose` (`src/printing/documents/ruled.ts`) took any line starting with "+" for a table border and threw `RULED_LINE_WIDTH`. 58mm and 80mm, bill and invoice.
- Fix: only real borders (`+-`, `+=`) and `|` rows must fill the width.
- Evidence: `src/printing/documents/approved.test.ts`. Acceptance: the refused invoice prints on the Ngong till.

## KI-435-RIDER-ACCOUNT-MISSING: Orders with a rider delivery fee refused in older restaurants

- 2026-12-28, P1, fixed and live since [#446](https://github.com/Xmanuel01/seramet-connect/pull/446) (`f1ba00e5`). Owner: finance. Affected `src/server/database/pos-invoice-ledger.ts` on `main` at `7de69ef2`.
- Observed (owner photo): "Order not saved: this branch's books have no approved rider delivery payable account in KES."
- Cause: account 2300 joined the standard chart after some restaurants were set up. A read-only check found three of four live restaurants without a `DELIVERY_PAYABLE` mapping.
- Fix: with no mapping at all, the first rider fee creates the standard account and its mapping in the same transaction as the invoice, as till payouts already do. A mapping that is pending, rejected or unusable is still refused.
- Evidence: `pos-invoice-ledger.test.ts`. Verified read-only on 2026-12-28: the refused Ngong order was invoiced at 13:54 UTC, with its fee posted to account 2300.

## KI-435-APP-CASH-DRAWER: Cash taken for app orders is missing from the drawer's expected cash

- 2026-12-27, P1, **open**, [#435](https://github.com/Xmanuel01/seramet-connect/issues/435). Owner: payments. Found on `main` at `b30ed0f7`.
- Verified by unit test: `recordDirectCompanyCollection` (`src/lib/seramet-repository.ts`) records the payment and the custody movement but no drawer cash movement, so `expectedCashMinor` leaves the cash out. `src/payments/day-close-checklist.test.ts` holds the proof.
- Impact: a correct count at close comes out over by the cash taken for app orders, and staff must give a reason for a difference that is not real.
- Attempted: Period Close now shows how much app-order cash is not in the expected figure. The posting is unchanged.
- Blocker: owner decision on which drawer receives the cash when more than one is open.
- Next: write the drawer movement with the collection, once per collection.
- Acceptance: after a cash app-order collection, expected cash includes it, a correct count shows no difference, and a repeated request adds it once.

## KI-435-CLOSE-READY: Daily close said "Ready to close" for a day the server refuses

- 2026-12-27, P1, fixed in the PR for [#435](https://github.com/Xmanuel01/seramet-connect/issues/435), not released. Owner: finance UI.
- Observed (owner photos): "Must fix 0 / Ready to close" beside about 20 "Order remains open at day close" lines. The page used the management snapshot checks, which do not look at open orders; the server refuses with `OPEN_ORDER`. That the listed orders are app orders not marked handed over is inferred from the photos; live data was not read.
- Fix: the page and `closeBusinessDay` share `classifyCloseReadiness` (`src/payments/daily-closing.ts`). App orders can be marked handed over from the checklist.
- Also fixed: Orders offered "Handed to rider" only for a status that does not exist, so an app order the kitchen had started could not be marked (`src/lib/app-order-handover.ts`).
- Also fixed: hand-typed app orders showed an internal `manual:<channel id>` instead of the app's name on the page, report and PDF.
- Evidence: `src/payments/day-close-checklist.test.ts`, `tests/e2e/day-close-handover.spec.ts`, `tests/e2e/daily-closing.spec.ts`.

## KI-435-APP-TENDER: End-of-day report counted counter payments for app orders as owed by the app

- 2026-12-27, P2, fixed in the PR for [#435](https://github.com/Xmanuel01/seramet-connect/issues/435), not released. Owner: finance reporting.
- `src/server/end-of-day.ts` put the whole app order under "Marketplace receivable" in Sales per payment method, even when the restaurant had taken M-Pesa or cash for it. Report only; no ledger posting was wrong.
- Fix: that money counts under the method it was paid with, and only the rest shows as "Owed by delivery apps". Cash still with a rider stays owed.
- Still true: the closing snapshot's Collections counts till bills only, so it can be lower than the report's money in.
- Evidence: `src/server/end-of-day.test.ts`.

## KI-435-SLOW-PRINTING: Slips take five to eight seconds to print

- 2026-12-28, P1, partly fixed in the implementing PR, not released. Owner: printing. Found on `main` at `f1ba00e5`.
- Observed (owner, Ngong). Audit times for one kitchen ticket (13:00 UTC): order saved to ticket claimed 1.7 s, claimed to print approved 1.9 s, approved to released by the bridge 2.7 s, released to settled 1.2 s. Approved to released since 20 Dec: median 2.4 s and longest 7.0 s at Ngong (7 slips), median 0.9 s at the other branch (50 slips).
- Causes in code: the bridge opened a new secure connection for each release (`local-print-bridge/server.mjs`); it started PowerShell and compiled its spooler helper for each slip (`transports.mjs`); release and approval ran their database steps one after another, with a three-query transaction around single inserts (`src/server/printing-api.ts`); the till checked for the result every 250 ms. That the new connection is most of Ngong's 2.7 s is a hypothesis: the branch's line was not measured.
- Fix (Print Bridge 3.11.0, each till PC must update): one connection kept open and opened ahead of the print, one spooler helper kept running, database reads together and single inserts. A slip given to the helper without an answer is still reported as uncertain and never sent again.
- Open: a kitchen ticket still needs three trips to Seramet after the order is saved (claim, approve, release). Next: let the approval claim the ticket itself. Owner decision: whether a lost reply may leave a ticket held for review for five minutes, as a lost claim reply does today.
- Evidence: `raw-spooler.test.mjs`, `reserve-client.test.mjs`, `printing-api.test.ts`. Acceptance: at Ngong on 3.11.0, approved to released is under 1 s for most slips, and no slip prints twice.

## KI-413-RECEIPT-LOGO-EDGES: Receipt logo prints faint between two vertical lines

- 2026-12-25, P2, fixed in [PR #413](https://github.com/Xmanuel01/seramet-connect/pull/413) (`4a9fb9e2`), not released; physical print at Westlands pending. Owner: printing.
- Observed (owner photo, Westlands cashier printer, text mode, 80mm): the Mona Swahili logo prints small and faint with a vertical line down each side, on bills, receipts and invoices.
- Cause (verified on the live branch logo, saved 2026-12-14): 218 x 200 dots with solid columns at x = 0 and x = 217 and the mark in one- and two-dot strokes, about 188 x 108 dots. `src/lib/receipt-logo.ts` (`processReceiptLogoFile`) scaled the picture onto a white canvas, so the outer pixels blended light; `hasDarkLogoBackground` read the perimeter and missed the dark background, and the later manual "Invert colours" (`invertPrintableLogo`) turned the rim into the two lines. Blank margins were scaled along with the mark.
- Fix: `printing-core/receipt-logo.mjs` `prepareReceiptLogo` clears border lines, trims margins, scales and thickens the mark; `src/server/printing-api.ts` applies it to every logo it sends, so the stored logo needs no re-upload and every bridge version benefits. Upload now skips the rim, clears rim lines and crops before scaling.
- Acceptance: a bill and a receipt from the Westlands cashier printer show the logo centred, without side lines, with the palm and lettering solid. A reverse-colour (mostly black) logo still prints as saved.

## KI-413-TEXT-MODE-BOLD-PAY-LINES: Till, amount and totals not bold on text-mode slips

- 2026-12-25, P3, fixed in [PR #413](https://github.com/Xmanuel01/seramet-connect/pull/413), needs Print Bridge 3.8.0 on each till PC. Owner: printing.
- Observed: owner asked for the Buy Goods till, amount, grand total and invoice lines in bold. On text-mode printers the bridge chooses bold (`local-print-bridge/escpos-encoder.mjs` `isStrongText`). Bridge 3.5.0 bolded none of these; 3.6.0+ bolds GRAND TOTAL, INV # and prints INVOICE large. The owner photo shows KITCHEN ORDER at normal size, which suggests the Westlands cashier PC runs a bridge older than 3.6.0 (hypothesis: the installed version was not read).
- Fix: 3.8.0 also bolds the pay-to line (Buy Goods Till, M-Pesa Paybill, Account, Pochi la Biashara), Till No., Amount and Amount Paid. Typeset documents use the bold pay style for the same lines.
- Acceptance: after Update on the Printers page, the cashier PC reports 3.8.0 and a bill shows these lines bold.

## KI-402-CONCURRENT-INVOICE-TEST — timing-dependent invoice concurrency test

- 2026-12-23, medium, open, [#402](https://github.com/Xmanuel01/seramet-connect/issues/402).
- **Seen:** `validate` on PR #403 head `21c1bc44` (run 51272501193) failed in `src/server/database/pos-invoice-ledger.test.ts` "serializes concurrent invoice issuance without duplicate revenue". The assertion was `expected [...] to have a length of 1 but got 2`: both concurrent `saveState` calls were fulfilled.
- **Not caused by #403:** that PR does not touch invoice saving. The same test passed on `main` (`a3dbce3c`), six times out of six locally, and on the one allowed CI re-run.
- **Cause, verified locally on 2026-12-23:** the test assumes the second of two concurrent saves is always refused. With the two saves forced one after the other, both succeed. The second applies the same state again as a no-op, and `invoices` and `journal_entries` still hold 1 row each. So revenue is not doubled; only the test's "exactly one fulfilled" assertion depends on timing. CI's run stopped at that first assertion, so its counts were not reported.
- **Next (owner decision):** either accept an identical repeat save as a no-op and assert 1 or 2 fulfilled with counts of 1, or make the second save of an already-issued invoice fail. Do not loosen the journal and invoice count assertions.
- **Acceptance:** the test is deterministic under both orderings, and the journal and invoice counts stay 1.

## KI-390-controls: Inaccessible actions and incomplete payment lists

- 2026-12-21, P1, candidate under test. UI and payments owners, [#390](https://github.com/Xmanuel01/seramet-connect/issues/390), [PR #391](https://github.com/Xmanuel01/seramet-connect/pull/391) stacked on [#388](https://github.com/Xmanuel01/seramet-connect/pull/388).
- On `ef9a7781`, link children using Btn without onClick were disabled, including Open POS and three purchasing links. The shared table Columns trigger also received a disabled button. `src/routes/payment-control.tsx:194,701,1133` limited the entire result set to 100 before computing unmatched counts, rendered only hidden mobile cards on desktop and omitted their selection handler. Operators could overlook a payment or be unable to choose it.
- Candidate: semantic navigation, keyboard-accessible selection and shared responsive payment list. Apply the 100-row limit only to rendering; reject stale selections and incompatible bank options. No payment engine or permission changes. Verify navigation, column toggling, the 101st payment, branch and date changes, partial balances and authorized matching against an isolated statement before release.
- Evidence and limits: the initial disposable Playwright sweep had 45 passes and one opt-in photo check skipped. This included mobile route/layout checks, not every button on every role. Six focused checks subsequently passed with photo lookup enabled, including navigation, Columns, daily close and approval. On `993e8553` the [mobile route CI job](https://github.com/Xmanuel01/seramet-connect/actions/runs/50779347556/job/156701432162) also passed. Recheck the final head; real provider writes, peripherals and role-by-role acceptance require separate operator validation.

- Final local follow-up on #391: TypeScript, scoped ESLint and Prettier passed. Four Playwright checks passed (1.7 min), including an End of Day refresh request and read-only 102-payment fixture. One fully matched row was excluded, 101 remaining rows were reachable, desktop keyboard and mobile card selection worked, and a KES 100 residual against KES 70 bank availability showed KES 70. Zero payment writes. Static action scan of 860 declarations across 223 TSX files left seven without direct handlers, all design-system examples (including the sample Empty component). This does not verify arbitrary callback behavior.

## KI-390-scope: Automatic matching and the date filter are not equivalent

- 2026-12-21, P1, open. Payments and reconciliation owners, [#390](https://github.com/Xmanuel01/seramet-connect/issues/390), [PR #391](https://github.com/Xmanuel01/seramet-connect/pull/391).
- Inspection at `993e8553`: `src/routes/payment-control.tsx:287` supplies the filtered date, but `src/server/database/authoritative-transaction-repository.ts:3270,3334` sets a normal automatic session's date from the active business clock. `src/payments/reconciliation-engine.ts:181` considers outstanding collections across dates, not just displayed search results. This could surprise an operator viewing a prior day. Manual entry previously selected the first tenant session irrespective of branch or date.
- The candidate surfaces the automatic scope, gates it from historical views (verified disabled in Playwright), scopes manual selection to the actual session and keeps server date protections. Do not narrow the ledger algorithm without finance sign-off on cross-day deposits. Require a two-branch, two-day disposable import with partial and late settlement, unmatched status, reversal, permission and closed-period checks before certifying reconciliation. No live matches authorized for this audit.

## KI-382-readiness: Supervisor close requests unavailable management data

- 2026-12-21, P2, candidate verified locally; release pending. Owner: management and finance UI. [#382](https://github.com/Xmanuel01/seramet-connect/issues/382), [PR #388](https://github.com/Xmanuel01/seramet-connect/pull/388). [#391](https://github.com/Xmanuel01/seramet-connect/pull/391) gates optional reads. The fresh 2.8-minute browser journey observed no supervisor management reads on open or refresh and completed sign-off. Verify manager access on the release candidate.
- On `ead91c7f` plus the journey harness changes, supervisor sign-off logged two management.view denials on initial load and refresh. `src/routes/period-close.tsx:81` unconditionally calls `useManagementIntelligence()`; `src/management/use-management-intelligence.ts:62` requests the control centre. The supervisor can reconcile and close but does not have the management permission. The server correctly denied the extra request; the drawer and day still closed and both report downloads worked.
- Impact: a supervisor may see a misleading read failure during a successful close. Limit the optional read and its UI to authorized users; retain all server close blockers. Verify no denied requests on open or refresh for a supervisor and working readiness for a manager. Do not grant additional access to make the error disappear.

## KI-382-bar: Newly configured Bar station can receive tickets without an operational Bar screen

- 2026-12-21, P1, owner workflow verified locally; staff acceptance pending. Owner: onboarding and kitchen teams. [#382](https://github.com/Xmanuel01/seramet-connect/issues/382), [PR #388](https://github.com/Xmanuel01/seramet-connect/pull/388), [simulation](END_OF_DAY_SIMULATION.md). [#391](https://github.com/Xmanuel01/seramet-connect/pull/391) adds explicit opt-in during onboarding or Printers & Devices setup. Existing branches are not silently enabled.
- Reproduced locally at `ead91c7f` plus journey-only changes. After choosing Kitchen screens and adding Kitchen and Bar in onboarding, one takeaway with a drink generated a NEW bar line. The owner opened /bar, saw one ticket, but Start was disabled. The local branch had kitchenMode=KDS_ONLY and no metadata.capabilities.BAR_MODULE. `src/onboarding/OnboardingWizard.tsx:352` persists stations and mode. `src/platform/adapters/print-profile-adapter.ts:230,438` treats an absent capability as false. `src/routes/bar.tsx:167` requires it. Kitchen-only station users cannot infer drink completion from their empty queue. Risk: missed drinks.
- The test checks the authorized all-station KDS separately. No override or entitlement changes made. Decide whether an explicit branch capability must be granted or setup should prompt for it. Surface readiness before allowing assignment to an unusable station. Require a fresh restaurant test showing permitted bar staff can Start, Ready and Serve one drink, kitchen-only staff cannot, and an explicitly disabled Bar screen stays disabled.

## KI-393 — Money paths found in the 21 Dec review

- 2026-12-21, base `47967d91`, [PR #393](https://github.com/Xmanuel01/seramet-connect/pull/393) (not merged, not released). Leads came from an external review; each was reproduced in code before fixing.
- **KI-393-PAYMENT-MATCH-ORDER** (P1, fixed in candidate): `src/payments/reconciliation-engine.ts` used `Math.abs(bank.amountMinor)` for every bank match, so collections, rider deposits and app payouts could match a money-out row; `matchSettlementToBank` had no branch check. `src/routes/payment-control.tsx` settlement Match took the first row with that absolute amount, and bank import took the first bank account. Fix: only money-in rows count (`bankMoneyInMinor`), manual and settlement matches refuse debits and other-branch rows, and `src/payments/bank-match-selection.ts` makes the page choose the same row whatever the order, asking the user when several fit. Manual match now uses the session for the selected branch and day. Acceptance: `src/payments/money-path-fixes.test.ts`.
- **KI-393-RIDER-BUSINESS-DAY** (P2, fixed in candidate): `src/payments/custody-ledger.ts` dated rider collection and remittance journals with the UTC calendar date, so a 03:30 Nairobi remittance before a 04:00 cutoff landed on the next business day. The delivery page date filter used a 0 cutoff. Both now use the branch timezone and cutoff. Acceptance: rider journal tests at 03:30 and 04:30 Nairobi.
- **KI-393-EMAIL-MINOR-UNITS** (P2, fixed in candidate): `src/server/email/layout.ts` `formatMoney` divided every currency by 100, so UGX 1,000 showed as UGX 10. Now uses `minorDigits`.
- **KI-393-STUCK-PAYMENT-PROMPT** (P1, partly fixed in candidate; first noted in the #381 review): if the provider call in `initiatePayment` threw, the saved intent stayed open with no provider reference. Every retry replayed it ("Check the previous payment request") and day close stayed blocked. The intent is now failed when the call throws, the same way a returned timeout already was. Still open: if the worker stops after the provider accepted the prompt but before the reference is saved, the intent stays open and the bill stays blocked. It is not closed by elapsed time, because the prompt may have gone out and a Daraja callback cannot match an intent without its checkout reference, so a second prompt could charge twice. Next (owner decision): a supervisor action that closes such an intent with a reason after checking the M-Pesa statement, or a Daraja status query keyed by our own reference. Acceptance: prompt tests at the end of `src/payments/pass-4-payments.test.ts`. Daraja is not connected in production today.
- **KI-393-ANALYTICS-MINOR-UNITS** (P3, open): `src/intelligence/evidence-tools.ts` `money()`, `src/intelligence/grounding.ts` (MINOR metrics), `src/crm/crm-ui.tsx` `minorToMajor` and `src/local-runtime/print-service.ts` divide by 100 for every currency. Correct for KES. Not changed because the analytics and CRM stores were not checked for how they store zero-decimal currencies; changing one side could break grounding. Next: confirm the stored unit, then use `minorDigits` consistently. Acceptance: a UGX tenant's insight text and CRM totals match the POS.
- **KI-393-GIFT-CARD-DATE** (P3, open): gift card and voucher issue journals (`src/payments/payment-orchestrator.ts`, `businessDate: stamp.slice(0, 10)`) use the UTC date because the issue has no branch. Next: decide which branch or tenant day an issue belongs to.

## KI-401 — Till cash controls (float, pay-outs, blind count)

2026-12-22, base `main` at `47967d91`, work on `claude/nifty-sagan-ouavv3` (PR [#399](https://github.com/Xmanuel01/seramet-connect/pull/399)), issue [#401](https://github.com/Xmanuel01/seramet-connect/issues/401).

### KI-401-CASHIER-NO-CASH-ADJUST

- **Status:** medium. Fixed for new businesses in the #401 work, not deployed. Existing businesses need an owner action.
- **Cause:** recording a safe drop, cash in or a pay-out needs `cash.adjust` (`src/platform/permissions.ts:288` at base). The standard Cashier and Supervisor roles (`src/platform/staff-role-presets.ts:42-90` at base) did not include it.
- **Impact:** a cashier with the standard role could not drop cash to the safe from their own drawer, so takings stayed in the till all day.
- **Fix:** both presets now include `cash.adjust`. Standard roles are installed only when missing, and existing roles are never changed.
- **Owner action:** existing businesses, Ngong included, need "Cash adjust" added to their Cashier and Supervisor roles in Settings > Roles. Not done: it changes live permissions and needs the owner's go-ahead.
- **Acceptance:** `src/server/cash-controls.test.ts` "gives the standard cashier role cash adjust so safe drops can be recorded". After deployment, a Ngong cashier records a safe drop from the till's Cash button.

### KI-401-PHONE-DIALOG-OFFSCREEN

- **Status:** high, fixed in PR #399, not deployed. Reported by the owner on 2026-12-22 with an iPhone screenshot of Menu > Add item.
- **Cause:** the phone bottom-sheet rule (`src/styles.css`, `.seramet-dialog-content` in the 767px media block) cancels the desktop centring with `translate: none` next to `transform: none`. The production minifier (Tailwind's `optimize`, lightningcss) drops `translate: none` in that combination. The built `styles-*.css` on `36a701b0` has no translate reset, so `translate-x-[-50%] translate-y-[-50%]` stays applied. Development builds keep the line, so it never showed locally.
- **Impact:** every dialog on a phone opened half off the left edge and raised by half its height. Seen on Add menu item; it affects all dialogs, including the new till cash dialogs.
- **Fix:** the rule also resets Tailwind's `--tw-translate-x`/`--tw-translate-y` to 0, which the minifier keeps.
- **Acceptance:** `src/styles.mobile-dialog.test.ts` runs the real Tailwind compile and minify and fails on the old rule. A production build renders the dialog full width on the bottom edge at 390px. After deployment: Menu > Add item on an iPhone opens as a full-width bottom sheet.

### KI-401-HUB-SUPERVISOR-PIN

- **Status:** medium, open (limitation of the #401 work).
- **Cause:** a supervisor approving on a cashier's till with their code and PIN goes through the cloud endpoint (`approverAtTill` in `src/lib/seramet-api.ts`, `PosIdentityService.verifyApprover` in `src/server/pos-auth-service.ts`). The branch hub (`src/local-runtime`) has no equivalent PIN check.
- **Impact:** on a hub-routed till the Cash sheet says "approve from Payment Control" instead. The supervisor must sign in on another device (or this one) to approve, or the cashier waits.
- **Next step:** verify the approver's PIN on the hub against the PIN material it already caches for offline sign-in, with the same lockout, then run `decideDrawerPayout` as that supervisor. See ROADMAP-401-HUB-PIN.
- **Acceptance:** a hub integration test where a cashier's pay-out is approved with a supervisor's PIN at the same till, and a wrong PIN is refused and counted towards lockout.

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

- **Status:** high; owner requested fix in [#432](https://github.com/Xmanuel01/seramet-connect/issues/432). Candidate implemented; production acceptance pending.
- **Original cause:**
  - `src/payments/refund-eligibility.ts:12-22` refunds only payments with `settlementStatus` `SETTLED` or `NOT_REQUIRED`.
  - Non-cash payments are created `PENDING`, for example at `src/payments/payment-orchestrator.ts:1851` and `src/lib/transaction-engine.ts:3343,3408,3444`.
  - A repository search at `47967d91` found no code that sets a payment's `settlementStatus` to `SETTLED`.
- **Reproduction:** settle an invoice by M-Pesa with a reference, then request a refund of any amount by M-Pesa. It fails with "Refund exceeds the remaining confirmed collection for this method".
- **Impact:** M-Pesa, card and bank sales cannot be refunded in Seramet; only cash can. The day still closes.
- **What was tried:** the simulation's M-Pesa refund was replaced with a cash refund. Nothing in the code was changed.
- **Fix:** distinguish confirmed, invoice-allocated collections from provider settlement. Pending legacy records alone, submitted references, unallocated transactions and synthetic migration evidence do not qualify. Keep receipt/method caps, refund reservations, independent approval and reversal evidence requirements.
- **Acceptance:** a test where an M-Pesa sale is confirmed, refunded by M-Pesa and the day closes, with the refund on the closing record.

### KI-398-VOID-VAT-ROUNDING

- **Status:** low, open.
- **Finding:** after `voidOrder` removes a line from an issued invoice, the corrected invoice's VAT can differ by one cent from the till's `vatTotals` for the same remaining lines. In the simulation the corrected invoice had KES 150.00 total and KES 20.68 VAT; the till's calculation gives KES 20.69.
- **Impact:** the day's VAT equals the sum of recorded invoices, so the close balances, but the corrected invoice disagrees with a fresh sale of the same items by up to KES 0.01.
- **Next step:** compare the void recomputation in `transaction-engine.ts` with `vatTotals` rounding (largest-group remainder). Use one function for both.
- **Acceptance:** a test that a voided-then-corrected invoice and a new invoice of the same lines carry equal VAT.

## KI-371 — Image Manager bulk quota exhaustion

- 2026-12-21, P1 follow-up, menu team, [#371](https://github.com/Xmanuel01/seramet-connect/issues/371), branch `fix/menu-image-provider-backoff`. Photo of Beef Pilau shows QUEUED, HTTP 429 and a scheduled retry, not evidence of a failed job or of which provider responded. At `47967d91`, `src/menu-images/providers.ts:295-305` limited Retry-After to 3600 seconds and interpreted HTTP dates as 60 seconds. This can send premature requests. `src/menu-images/service.ts:1048-1057` retained the restrictive expanded automatic query on Commons. The candidate reads both delay formats, handles Commons rate limits in HTTP 200 bodies, uses short automatic discovery on both indexes and labels waiting items. No provider, quota or production configuration changes. Local suite: 58 passed, including staggered recovery with one source still blocked, scheduled redelivery, licence checks and alternate queries. Remaining gate: final CI, authorized release, then observe a real queued job transition without duplication. Live provider capacity and the photographed job's eventual disposition are unknown.

- 2026-12-19, P1, candidate pending production verification. Owner: platform and menu team, [#371](https://github.com/Xmanuel01/seramet-connect/issues/371), branch `fix/menu-photo-quota-recovery`.
- Evidence at `c344527c`: `src/menu-images/service.ts:1014` debited the business before provider admission. Cooldowns and lease conflicts became failures, with ordinary job retries consuming more quota. `src/routes/menu-images.tsx:291` counted failed searches as completed. Report: 326 failures, 10 reviews, 100% progress. Read-only production aggregates confirmed daily-limit, cooldown and lease errors. Counts include multiple runs, not unique external requests.
- Impact: bulk photo sourcing stalls; existing orders and photos need no repair. Candidate reserves counters atomically, staggers jobs, reschedules blocked searches in `src/server/workers.ts` and separates waiting, failed and completed progress. No quota reset, schema change or automatic replay of historical failures.
- [PR #373](https://github.com/Xmanuel01/seramet-connect/pull/373) verification: the initial live test at `4c52b49f` timed out with zero reviews. Openverse returned no usable candidates for the expanded Ugali query, Commons reported search overload, and the disposable queue ignored initial delivery delays. The revised automatic Openverse query uses the dish name for discovery and expanded terms for ranking. The local queue now honors delays. All three Playwright cases passed, including four eligible candidates and two approvals with real source verification on a disposable tenant, and a separate simulated 326-failure retry.
- Gate: exact-candidate CI and owner promotion, active durable scheduler and provider capacity. Operator: use **Retry failed** once for unexpired failures. Accept when the previous reviews remain, blocked work resumes after reset without exhausting attempts, and failed rows no longer produce a full progress bar. Production batch recovery not yet verified.

| ID                                 | Status                                                                                                                                                                                                        | Description                                                                                                                                                                                                                                                                                                                                                                                                                                  | Evidence / next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KI-001                             | Candidate validated, not deployed                                                                                                                                                                             | Historical CI dependency audit, inventory fixture and interrupted menu-import browser failures.                                                                                                                                                                                                                                                                                                                                              | [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); candidate-specific six checks passed on c72947e. Main-based docs PR #291 head 735690b5 failed dependency audit on 13 Dec ([CI run](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208)); cross-spawn critical/high and minimatch moderate findings, downstream checks skipped. Resolve using the separately approved stabilisation candidate, then validate exact release SHA. Do not claim production resolution. |
| KI-002                             | Baseline identity verified; UI acceptance pending                                                                                                                                                             | Production at 88223c7a contains #280 unchanged in src/routes/marketplace.tsx. This does not include the new HC corrections.                                                                                                                                                                                                                                                                                                                  | [#280](https://github.com/Xmanuel01/seramet-connect/pull/280), [release gate](PRODUCTION_READINESS.md), [Worker evidence](PRP_CLOUDFLARE_EVIDENCE.md).                                                                                                                                                                                                                                                                                                                                                                                                                |
| KI-003                             | Reproduced; fix in review, not deployed                                                                                                                                                                       | Owner reported marketplace integration/order-entry complexity and prior missing Uber Eats orders/connection.                                                                                                                                                                                                                                                                                                                                 | Root causes and fix in [KI-003 follow-up](#ki-003-follow-up-2026-12-14-high-fix-in-review) below. Do not replay live orders.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| KI-330-RECEIPT-LOGO-RASTER         | Fixed in branch `claude/nifty-albattani-f0v4ej`; not released, physical acceptance pending                                                                                                                    | Image-mode (raster) printers printed bills, receipts and invoices without the saved receipt logo since typeset v3 printing (96f1188). Text-mode printers were unaffected.                                                                                                                                                                                                                                                                    | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-330-SLIP-DETAILS                | Implemented in branch `claude/nifty-albattani-f0v4ej`; not released, owner review of printed output pending                                                                                                   | Owner reported bills, invoices and receipts print too short and sparse.                                                                                                                                                                                                                                                                                                                                                                      | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-330-PRINTERS-PAGE-CRASH         | Page fix merged to main in #331 (c4cabf9); save warning in #340; production acceptance pending                                                                                                                | Printers page showed "This page didn't load" in production when two printers claim the same station.                                                                                                                                                                                                                                                                                                                                         | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| SEC-358-ANY-DEVICE-PIN             | Implemented in PR [#358](https://github.com/Xmanuel01/seramet-connect/pull/358); not merged, not released                                                                                                     | Owner asked (18 Dec 2026) that anyone with a login can sign in on any device. Staff PIN sign-in was refused on every device that isn't an enrolled till.                                                                                                                                                                                                                                                                                     | See section below. Needs migration 0046 applied before the Worker that expects schema 46.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| KI-366-CAPTURE-RACE-409            | Accepted by design, PR [#366](https://github.com/Xmanuel01/seramet-connect/pull/366); not released                                                                                                            | With hybrid event capture, a sale that commits at the exact moment an installation is enrolled or the last one revoked gets one "changed concurrently, retry" (409) and writes nothing.                                                                                                                                                                                                                                                      | Test "refuses a commit whose capture state changed after it was read" in `src/server/hybrid-sync-api.test.ts`; existing clients retry conflicts. [Guarantees](hybrid/phase-2/GUARANTEES_AND_RECOVERY.md).                                                                                                                                                                                                                                                                                                                                                             |
| KI-366-FAIL-CLOSED-CONTRACT        | Accepted by design, PR #366; not released                                                                                                                                                                     | For a restaurant with capture on, committing a transaction collection that has no event contract fails the commit rather than dropping its event.                                                                                                                                                                                                                                                                                            | `src/hybrid/domain-events.test.ts` fails if a persisted collection lacks a contract, so this cannot ship unnoticed.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-370-STOCK-REFERENCE             | Found 2026-12-19 while testing hybrid Phase 3 (PR #370); pre-existing in main and production schema; not fixed                                                                                                | An order whose recipes produce two stock movements (two lines that consume stock, or one recipe with two ingredients) cannot be settled: the unique index `uq_authoritative_stock_movement_reference` allows one `state:stockMovements` row per (tenant, branch, reference = order id), so the second movement fails the commit with "changed concurrently" (409). Same in the cloud and on the local till.                                  | Reproduced with the cloud repository in a scratch test; production index confirmed read-only (2026-12-19); production has no `state:recipes`, `state:inventory` or `state:stockMovements` rows today, so no live sale is affected. Fix needs an owner decision: aggregate consumption per SKU into one movement per order, or widen the index (migration).                                                                                                                                                                                                            |
| KI-370-LOCAL-RUNTIME-NOT-WIRED     | Accepted for Phase 3, PR #370; not released                                                                                                                                                                   | The local runtime trades offline through its API and tests, but the POS screens still call only the cloud, and the POS shell is not served offline. A cashier cannot use it from today's screens yet.                                                                                                                                                                                                                                        | [Phase 3 limitations](hybrid/phase-3/CERTIFICATION.md#known-limitations); Phase 4 item 6.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| KI-370-WINDOWS-UNVERIFIED          | Open, PR #370                                                                                                                                                                                                 | Windows service scripts, ACLs, DPAPI and spooler printing were written on Linux and never run on Windows.                                                                                                                                                                                                                                                                                                                                    | Certify on a test till before any pilot ([Windows service](hybrid/phase-3/WINDOWS_SERVICE.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| KI-P5-PASS9-CLOCK                  | Found 2026-12-20 while certifying hybrid Phase 5; pre-existing (fails identically on the Phase 4 base ec3ddba); not fixed                                                                                     | `src/intelligence/pass-9-intelligence.test.ts` "sends tenant-neutral, minimized evidence to a managed gateway" (line 478) fails when run between 00:00 and 04:00 Nairobi: the business day is still the previous date (240-minute cut-off), the evidence has no data, and the expected `UNTRUSTED_INSTRUCTION_TEXT` marker is absent. Passes at other hours.                                                                                 | Reproduced at 00:39 UTC on both branches; GitHub's validate job failed the same way at 00:56 UTC and passed after 01:00 UTC. Fix: give the test a fixed clock. Acceptance: passes at any hour.                                                                                                                                                                                                                                                                                                                                                                        |
| KI-P5-DPAPI-SCOPE                  | Found 2026-12-20 in Phase 3 code (PR #370) while preparing the Phase 5 Windows checks; fixed in the Phase 5 PR, not released                                                                                  | The secret store sealed secrets with DPAPI CurrentUser scope, so secrets the service (LOCAL SERVICE) created could not be read by an administrator's command line and vice versa (enrolment, pairing codes, key export). Each read also started PowerShell.                                                                                                                                                                                  | Now LocalMachine scope behind the data-folder ACL, with CurrentUser fallback for old secrets and an in-process cache (`src/local-runtime/secret-store.ts`). Acceptance: the Windows smoke step "pairing code beside the running service" passes.                                                                                                                                                                                                                                                                                                                      |
| KI-P5-WINDOWS-INSTALLER-UNVERIFIED | Open, Phase 5 PR; not released                                                                                                                                                                                | The installer passed 23 install, repair and uninstall checks on GitHub's Windows runner (commit 81ea0e2), but has never run on a till: no power cut, real printers, version-to-version upgrade or multi-PC network.                                                                                                                                                                                                                          | Run the [Windows installer checks](hybrid/phase-5/WINDOWS_INSTALLER.md#automated-checks) and a power-cut drill on a test till.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| KI-P5-BACKUP-TEMP-FILES            | Found 2026-12-20 on the Windows runner in Phase 3 code (PR #370); fixed in the Phase 5 PR, not released                                                                                                       | Each backup left the unencrypted temporary image's `-wal` and `-shm` files in the backups folder; a WAL can hold plain business data.                                                                                                                                                                                                                                                                                                        | `removeDatabaseFiles` in `src/local-runtime/backup.ts`; Windows check "no unencrypted temporary files left in backups" passes.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| KI-P5-INSTALLER-UNSIGNED           | Open; owner decision 2026-12-20: no budget for a certificate now (Azure Artifact Signing public trust excludes Kenyan companies). Not a blocker for Seramet's own pilot; blocks selling to other restaurants. | No code-signing certificate exists; installers are named `-UNSIGNED` and automatic updates cannot start.                                                                                                                                                                                                                                                                                                                                     | [Code signing](hybrid/phase-5/CODE_SIGNING.md); SmartScreen steps and SHA-256 check in [onboarding](hybrid/phase-6/ONBOARDING.md).                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| KI-P6-AUTHORITY-UNVERIFIED-DATA    | Found 2026-12-20 in Phase 3/5 code while certifying Phase 6; fixed in the Phase 6 PR, not released                                                                                                            | A hub could take transaction authority over downloaded data that had only been count-checked (same count with a missing and an extra row, or different amounts, passed).                                                                                                                                                                                                                                                                     | `MIGRATION_VERIFIED` readiness check (`src/local-runtime/readiness.ts`) after content and money verification (`src/local-runtime/migration.ts`). Acceptance: `local-runtime-migration.integration.test.ts` tamper and swapped-row tests.                                                                                                                                                                                                                                                                                                                              |
| KI-P6-BOOTSTRAP-RATE-LIMIT         | Found 2026-12-20 (Phase 6 test with small pages); fixed in the Phase 6 PR, not released                                                                                                                       | The download failed outright when the cloud's per-installation limit (120 requests/min) answered 429, which a large restaurant's first download can reach.                                                                                                                                                                                                                                                                                   | `patientCloud` waits out 429/503 with the cloud's hint. Acceptance: rate-limit unit test.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| KI-P6-LAN-BENCH-TIMEOUT            | Found 2026-12-20; fixed in the Phase 6 PR                                                                                                                                                                     | The opt-in LAN benchmark had no timeout and failed at Vitest's 5 s default.                                                                                                                                                                                                                                                                                                                                                                  | 180 s timeout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| KI-P6-HUB-NOT-ON-POS               | Code in PR (branch `feature/hybrid-pos-hub-routing`, on top of #377), 2026-12-20; open until a real browser and till pass                                                                                     | The cashier screens called only the cloud, so a hub could not take a branch's sales from Seramet's screens. Blocks PILOT.                                                                                                                                                                                                                                                                                                                    | Done in code: hub client (`src/lib/hybrid-hub-client.ts`) wired into `use-transaction-engine.ts` and the menu, hub PIN sign-in, recovery mode ([POS on the hub](hybrid/phase-6/POS_HUB_ROUTING.md)). Acceptance still needed: Chrome/Edge on `pos.seramet.co.ke` against a Windows hub and a terminal (KI-P6-POS-HUB-BROWSER).                                                                                                                                                                                                                                        |
| KI-P6-POS-HUB-BROWSER              | Open, 2026-12-20                                                                                                                                                                                              | The hub routing has run only in node (same client code, real hub, browser origin). Private Network Access preflight, Chrome/Edge's local network permission prompt and React rendering of the hook in hub modes are unverified.                                                                                                                                                                                                              | Run the POS on a Westlands PC with the hub and one terminal; record the prompt, the PIN dialog, a full order-to-receipt flow, a hub stop, and a reload and a restart with the network cable out (offline page). Owner: engineering with the on-site drill (R-4).                                                                                                                                                                                                                                                                                                      |
| KI-P6-POS-HUB-UNTRACKED-RETRY      | Open, 2026-12-20, `src/hooks/use-transaction-engine.ts` hub path                                                                                                                                              | Only `upsertOrderDraft`, `upsertAndSendKitchen` and `requestBillWithDraft` keep a recovery key. If the hub's reply to any other command (for example a payment) is lost, the cashier's retry gets a new key; the expected-revision check refuses most stale retries, but not all. Same behaviour as the cloud path for commands that are not queued offline.                                                                                 | Extend the recovery marker to settlement and refund commands, or retry once automatically with the same key after the hub answers again.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| KI-P6-POS-HUB-CLOUD-QUEUE          | Open, 2026-12-20                                                                                                                                                                                              | A till whose browser still holds offline commands for the cloud is refused hub sales (by design, so a sale is not recorded twice), and no screen lets a manager resolve those commands while the cloud is fenced.                                                                                                                                                                                                                            | Cutover check: every till online with no pending offline commands before PILOT ([POS on the hub](hybrid/phase-6/POS_HUB_ROUTING.md)). Add a manager resolution screen.                                                                                                                                                                                                                                                                                                                                                                                                |
| KI-P6-OFFLINE-START-ONE-PERSON     | Open, 2026-12-20, `src/lib/pos-offline-shell.ts`                                                                                                                                                              | After a browser restart during an internet outage, only the person whose start-up record is saved on that till can open the POS (with their PIN on the hub). Another cashier cannot sign in until the internet returns, because their identity, permissions and module access come from the cloud.                                                                                                                                           | Build the offline start from the hub's own session (`auth/staff`, `auth/session`) with module access derived on the hub. Owner decision whether one person per till is acceptable for the pilot.                                                                                                                                                                                                                                                                                                                                                                      |
| KI-P6-POS-HUB-CSP                  | Fixed 2026-12-20 in PR #378, not released                                                                                                                                                                     | The page's Content-Security-Policy allowed loopback calls only to the print bridge (48777), so a browser would have blocked every request to the branch service (47821).                                                                                                                                                                                                                                                                     | `connect-src` now includes `127.0.0.1:47821` and `localhost:47821` (`src/server.ts`). Acceptance: real-browser check (KI-P6-POS-HUB-BROWSER).                                                                                                                                                                                                                                                                                                                                                                                                                         |
| KI-P6-RIDER-ON-HUB                 | Open, 2026-12-20                                                                                                                                                                                              | Delivery dispatch and rider cash settlement are allowed on the hub but no hub drill covers them (needs rider staff, attendance, own-delivery channel in the fixture).                                                                                                                                                                                                                                                                        | Add the fixture and a drill to `local-runtime-bidirectional.integration.test.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| KI-P5-WAITER-PHONES                | Open, Phase 5 PR                                                                                                                                                                                              | Phones and browser-only devices have no pairing screen and do not trust the hub's self-signed certificate; waiter devices must be Windows terminals for now.                                                                                                                                                                                                                                                                                 | [L5-3](hybrid/phase-5/KNOWN_LIMITATIONS.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| KI-P4-FORCED-REVOKE-REVIEW         | Accepted by design, Phase 4 PR; not released                                                                                                                                                                  | After a manager force-revokes a branch from an unreachable till, every sale that till recorded afterwards arrives later as a held `AUTHORITY_FENCED` conflict that a manager must retry or dismiss.                                                                                                                                                                                                                                          | Drill "holds a till's sales for review after a forced revocation"; [authority model](hybrid/phase-4/TRANSACTION_AUTHORITY_MODEL.md#partitions).                                                                                                                                                                                                                                                                                                                                                                                                                       |
| KI-P4-MARKETPLACE-ACK-UNREVIEWED   | Open, Phase 4 PR; not released                                                                                                                                                                                | Provider acknowledgement models (Uber Eats, Glovo, Bolt Food) were not reviewed for branches run by a till; no provider was tested in Phase 4.                                                                                                                                                                                                                                                                                               | Review per provider before any marketplace branch goes hybrid ([L-7](hybrid/phase-4/KNOWN_LIMITATIONS.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| KI-P4-NO-MANAGER-UI                | Open, Phase 4 PR; not released                                                                                                                                                                                | Authority grant/handover, conflicts, payment-reference decisions and branch freshness have APIs but no screens.                                                                                                                                                                                                                                                                                                                              | Phase 5 ([requirements](hybrid/phase-4/PHASE_5_REQUIREMENTS.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ID                                 | Status                                                                                                                                                                                                        | Description                                                                                                                                                                                                                                                                                                                                                                                                                                  | Evidence / next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------         | -----------------------------------------------------------------------------------------------------------                                                                                                   | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------                                                                                                                                                                                                                                                                    | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KI-001                             | Candidate validated, not deployed                                                                                                                                                                             | Historical CI dependency audit, inventory fixture and interrupted menu-import browser failures.                                                                                                                                                                                                                                                                                                                                              | [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); candidate-specific six checks passed on c72947e. Main-based docs PR #291 head 735690b5 failed dependency audit on 13 Dec ([CI run](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208)); cross-spawn critical/high and minimatch moderate findings, downstream checks skipped. Resolve using the separately approved stabilisation candidate, then validate exact release SHA. Do not claim production resolution. |
| KI-002                             | Baseline identity verified; UI acceptance pending                                                                                                                                                             | Production at 88223c7a contains #280 unchanged in src/routes/marketplace.tsx. This does not include the new HC corrections.                                                                                                                                                                                                                                                                                                                  | [#280](https://github.com/Xmanuel01/seramet-connect/pull/280), [release gate](PRODUCTION_READINESS.md), [Worker evidence](PRP_CLOUDFLARE_EVIDENCE.md).                                                                                                                                                                                                                                                                                                                                                                                                                |
| KI-003                             | Reproduced; fix in review, not deployed                                                                                                                                                                       | Owner reported marketplace integration/order-entry complexity and prior missing Uber Eats orders/connection.                                                                                                                                                                                                                                                                                                                                 | Root causes and fix in [KI-003 follow-up](#ki-003-follow-up-2026-12-14-high-fix-in-review) below. Do not replay live orders.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| KI-330-RECEIPT-LOGO-RASTER         | Fixed in branch `claude/nifty-albattani-f0v4ej`; not released, physical acceptance pending                                                                                                                    | Image-mode (raster) printers printed bills, receipts and invoices without the saved receipt logo since typeset v3 printing (96f1188). Text-mode printers were unaffected.                                                                                                                                                                                                                                                                    | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-330-SLIP-DETAILS                | Implemented in branch `claude/nifty-albattani-f0v4ej`; not released, owner review of printed output pending                                                                                                   | Owner reported bills, invoices and receipts print too short and sparse.                                                                                                                                                                                                                                                                                                                                                                      | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-330-PRINTERS-PAGE-CRASH         | Fixed in branch `claude/nifty-albattani-f0v4ej`; not released                                                                                                                                                 | Printers page showed "This page didn't load" in production when two printers claim the same station.                                                                                                                                                                                                                                                                                                                                         | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| BRANCH-364-ADD-FORM-HIDDEN         | Fixed in PR [#364](https://github.com/Xmanuel01/seramet-connect/pull/364); not merged, not released                                                                                                           | Setup › Branches hid the add-branch form until the first branch went live, so restaurants registered a second business instead of adding a branch.                                                                                                                                                                                                                                                                                           | See section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| BRANCH-364-MONA-SEPARATE-BUSINESS  | In progress; old Westlands test business switched off 19 Dec, Westlands branch to be added after #364 release                                                                                                 | Mona Swahili's Ngong location is a separate business (tenant `b06dee43…`) from the Westlands business (tenant `17e9baba…`).                                                                                                                                                                                                                                                                                                                  | See section below. Live data change; plan only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| SEC-364-ORPHANED-OWNER-LOGIN       | Open; owner decision needed                                                                                                                                                                                   | The Westlands business's only owner sign-in points to an identity that no longer exists in Supabase Auth, so signing up again with the same email found no restaurant.                                                                                                                                                                                                                                                                       | See section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| SEC-385-HUB-STALE-ROLES            | Fixed in release PR [#385](https://github.com/Xmanuel01/seramet-connect/pull/385); hub not switched on anywhere                                                                                               | A hub's configuration refresh deleted `user_branches` before `user_roles`, `users` and PIN rows, whose scope is read through `user_branches`, so a removed role kept granting its permissions on the hub.                                                                                                                                                                                                                                    | Staff IDs are captured before the deletes (`src/local-runtime/sync-client.ts`); test "replaces a changed role after a configuration change" fails on the old code.                                                                                                                                                                                                                                                                                                                                                                                                    |
| SEC-385-HUB-PAY-VISIBLE            | Fixed in release PR #385; hub not switched on anywhere                                                                                                                                                        | The hub's transaction read and mutation responses returned the full state, including employees' monthly pay, to any cashier.                                                                                                                                                                                                                                                                                                                 | Hub responses now use the cloud's `filterStateForActor` (moved to `src/lib/transaction-read-filter.ts`); test "hides staff pay from a cashier, as the cloud does".                                                                                                                                                                                                                                                                                                                                                                                                    |
| KI-385-HUB-KITCHEN-READ            | Open; pilot item, hub not switched on anywhere                                                                                                                                                                | Kitchen-only and bar-only staff (`kitchen.view`/`kitchen.operate` without order permissions) are refused by the hub's transaction and kitchen-ticket reads, and the hub has no per-person station access.                                                                                                                                                                                                                                    | Cloud gives them a station-filtered view (`staff-device-policy.ts`). Add station access to the hub snapshot and the same filtered read before kitchen screens run on a hub.                                                                                                                                                                                                                                                                                                                                                                                           |
| KI-372-STOCK-REFERENCE             | Fixed in PR #372; not merged, not released                                                                                                                                                                    | An order whose recipes post two stock movements (two lines that consume stock, or a recipe with two ingredients), and a purchase order received in more than one line, could not be saved: the index `uq_authoritative_stock_movement_reference` allows one `state:stockMovements` row per (tenant, branch, reference), and every movement of an order or purchase order used the same reference. Found while testing hybrid Phase 3 (#370). | Fix (code only, no migration): sale consumption is summed into one movement per stock item per order with reference `ORDER:SKU`; purchase order receipts get a reference per movement; both carry `sourceId`, which the inventory ledger uses as `source_id`, so reports still group by order. Tests: `src/server/recipe-stock-consumption.test.ts` (fail before, pass after). Production had no recipe stock or stock movements on 2026-12-19 (read-only check), so no stored data needs changing.                                                                   |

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
- **HC-306-bank-import** (Medium, Fixed in [PR #393](https://github.com/Xmanuel01/seramet-connect/pull/393), not released): Bank statement import posted to the first bank account in list order. With more than one active bank account the user now chooses; see KI-393-PAYMENT-MATCH-ORDER.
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

- **FIN-305a, medium: non-cash refunds cannot be requested (candidate fix #432; see KI-398-NONCASH-REFUND-BLOCKED).** Settled M-Pesa and card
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

#### KI-289-pending-allocation | 2026-12-21 | medium, open

Owner: payments engineering, [#289](https://github.com/Xmanuel01/seramet-connect/issues/289).
On `47967d91`, using the mixed-shift fixture in `src/finance/full-day-simulation.test.ts`,
replace the second order's settlement with `applyConfiguredPayment` using the M-Pesa method,
invoice ID, exact amount in minor units and a unique manual reference, without provider evidence.
The migrated SQLite repository aborts with `PAYMENT_NOT_CONFIRMED`. The wallet path
(`src/lib/seramet-repository.ts:1121`) creates an UNVERIFIED transaction with allocations
(`src/payments/payment-orchestrator.ts:1794`), which migration 0032 correctly prohibits.
This blocks persistence of that pending operation; it is not evidence of a lost live sale.
The regular invoice screen uses `settleInvoice` for cashier-confirmed references, which passed.
Pending references are not confirmed payments. Check offline and provider callers on disposable
PostgreSQL before changing this contract. Accept only explicit rejection before persistence or
durable pending evidence with zero allocation until verified, then exactly one allocation on replay.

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

### KI-394-POS-BUTTON-AUDIT — POS button audit and stale refund e2e expectations

- Date: 2026-12-21; priority P2 test reliability; owner QA workstream [#394](https://github.com/Xmanuel01/seramet-connect/issues/394). Inspected baseline `47967d9`.
- Verified: a static scan of 222 non-test `.tsx` screens found no clickable control without an action, no empty or placeholder handler and no `#` link; the only two always-disabled items are the informational notification-menu rows in `src/components/app/AppShell.tsx` (~L1204, ~L1271), which are correct. All 312 client `/api/` paths resolve to a server route (pattern matching plus manual check of regex/segment routes in `daily-closing-api.ts`, `etims/etims-api.ts`, `guest-api.ts`, `lib/seramet-api.ts`). The only `not implemented` paths (`inventory/valuation.ts` FIFO, `onboarding-service.ts` commit for `OPENING_STOCK`/`CONFIGURATION` import kinds) are not reachable from any screen. Local disposable run: default pilot e2e suite 83 passed / 1 skipped plus 8 activated-staff passed; `site-lifecycle-audit.spec.ts` 2 passed / 1 skipped (scenario-gated) on a fresh seed.
- KI-394-REFUND-APPROVER (open): `tests/e2e/audit-corrections.spec.ts` L65 requests and approves a refund as the same manager. `RefundsWorkspace.tsx` `mayApprove` (~L96) correctly blocks self-approval, so "Approve selected" stays disabled and the test times out at L167. Not a product defect. A failed run also leaves `DRAWER-000001` open, which makes a later `site-lifecycle-audit.spec.ts` close-day step wait for its count when both run on the same seed. Next step: seed a second employee with `paymentsRefundApprove` on a trusted device in `scripts/seed-pilot-e2e.ts` and approve with that token. Acceptance: test passes and still asserts self-approval is refused.
- KI-394-RETURNS-REDIRECT (fixed in branch `fix/stale-refund-e2e-expectations`): `/returns` redirects to the dedicated `/refunds` page (`src/routes/returns.tsx` L6); the test still expected `/payment-control?tab=refunds`. Expectation updated. Acceptance: L296 test passes on the next disposable run.
- Not tested: production (`pos.seramet.co.ke`) — no synthetic transactions per release policy; live provider integrations; printers and local bridge hardware.

## KI-404 — Direct merchant M-Pesa operations

2026-12-24, base `a3dbce3c`, [#404](https://github.com/Xmanuel01/seramet-connect/issues/404), candidate only. No production funds, migration, deployment, or live provider verification authorized.

- **KI-404-HYBRID-EVIDENCE (P0, hardened):** an amount/reference-only match and reason-only manager verification could authorize settlement without adequate proof. Scope evidence to the branch, currency, configured provider connection or financial account, positive amount, and eligible unmatched source. Reject differing details on reference replay, conflicting evidence and reuse. Only a successful transactional state transition sends a device decision. Manager rejection remains possible; manager assertion is not provider evidence.
- **KI-404-HYBRID-CLOUD-ALLOCATION (P0, candidate):** `mpesa-matching.ts`, `hybrid-operations-store.ts`, `hybrid-ingestion.ts`, `settlement-service.ts` and the local transaction service now select an exact wholly unallocated provider-confirmed direct collection, wait for its synced record, and consume its original ID rather than posting a second payment. A disposable cloud-to-till test exposed the immutable-payment trigger and missing local relational payment mirror; existing confirmed rows are now unchanged, balances are derived from append-only allocations, and missing local mirrors are inserted without editing existing payments. Connected wallets cannot rely on a bank-only asserted reference. Conflicting/used receipts remain pending. Release requires real concurrent till, callback and closed-period validation.
- **KI-404-CALLBACK-RECOVERY (P1, candidate):** durable retries recover authenticated callbacks previously received. Sandbox provider Pull Transactions registration and bounded 48-hour page import are now implemented separately, including scoped row validation, overlap deduplication, closed-period review and explicit page offsets. Provider-specific request transport must be selected after confirming the actual merchant contract; no automatic polling or cursor advancement across unreviewed gaps is certified. Older records need authorized statement imports. [Safaricom Pull Transactions](https://developer.safaricom.co.ke/apis/PullTransaction).
- **KI-404-PROVIDER-OPERATIONS (P1, candidate):** sandbox balance inquiry, full approved-refund reversals and B2C/B2B payouts are exposed via branch-scoped authenticated API and UI. Organization payouts require distinct maker/checker, durable one-shot request claim, exact result correlation and balanced ledger posting on confirmed success. Timeout/unmatched results remain reviewable; no automatic resubmission. Partial/multi-collection refunds, fee/transfer variants, and actual merchant contract/entitlement certification remain open. Existing live manual refund workflows are retained until live reversal certification.
- **KI-404-SETTLEMENT-FEED (P1, partial):** sandbox exact reconciliation of separately imported, explicitly provider-linked bank credits to a configured separate bank account is implemented; ambiguous, used, mismatched or closed-date evidence is not matched. This is not a provider/bank settlement feed, nor automated polling, nor gross/fee/net aggregation. Confirm merchant feed source, entitlement, schema, stable transfer IDs, date/time semantics, bank ownership and aggregate/fee handling before implementation. Existing bank statement import remains available.

## Till printing and offline exit at Ngong, 2026-12-24 ([#406](https://github.com/Xmanuel01/seramet-connect/issues/406))

Inspected at `a3dbce3c`. Severity high: the branch could not print from Seramet.

- KI-406-BRIDGE-TOKEN-LOST (fixed in branch `claude/fix-print-bridge-relink`; physical print not yet confirmed). Evidence: 13 `PRINT_DELIVERY_AUTHORIZED` events on 24 Dec with no `PRINT_DELIVERY_RESERVED`, while every one on 15 and 17 Dec was reserved; kitchen tickets stayed PENDING, or settled UNCERTAIN with no authorisation request. Reproduced on the released 3.6.0 bridge: when the browser no longer holds the bridge token, `/health` still reports paired, `/jobs` answers 401 and `/pair` answers 409. That the Ngong browser lost its token is inferred from these records, not read from the till; why it was lost is unknown. Fix: `local-print-bridge/service.mjs` accepts a new token when the enrollment carries the same Seramet-issued signing key and scope; the Printers page says the browser is not linked; test prints stop before asking the server. Acceptance: on the Ngong till, a test print and a kitchen ticket come out and each has a RESERVED event.
- KI-406-BRIDGE-DOWNLOAD-HIDDEN (fixed, same branch). `PrinterAdministration.tsx` offered the download only when no bridge answered or it was outdated. It is now always offered.
- KI-406-OFFLINE-APP-EXIT (fixed, same branch). Offline, a page whose code was never loaded failed like a stale build and `PageError.tsx` passed it to the root boundary, unmounting the app and the open POS; a refresh also locked the cashier out. The page now shows an offline message in place, and leaving asks first while offline.
- KI-406-OFFLINE-SALES-NOT-ACTIVE (open, owner decision). Production has no `sync_devices`, no `hybrid_branch_authority` and no published branch hub installer, so no branch can start or sell offline. Blockers and steps: [readiness verdict](hybrid/phase-6/READINESS_VERDICT.md), PRR-P5-LAN-INSTALLER. Next step: owner approves a SHADOW hub at one branch, then the on-site till drill. Update 2026-12-27: still so. A read-only production count found 0 `sync_devices` and 0 `hybrid_branch_authority` rows. `src/local-runtime/authority.ts` refuses authority when the installation environment is production (`LOCAL_AUTHORITY_NOT_CERTIFIED`), so an installed hub cannot sell there, and no screen created its enrolment credential (R-3). The owner asked for a download in the navigation: `WindowsAppDownload.tsx`, shown to people with `device.activate`, says it cannot sell offline yet, and `windows-runtime-release.yml` publishes the unsigned installer as a pre-release on merge. Not released. The same dialog now connects the PC it is open on (`src/lib/branch-pc-setup.ts`, tested against the real runtime in `branch-pc-setup.integration.test.ts`); it has not run in a real browser against a Windows install (local network permission prompt). The first connection turns on event capture for the whole restaurant, not only the branch (KI-366-CAPTURE-RACE-409, KI-366-FAIL-CLOSED-CONTRACT), and the PC then polls the cloud, so watch sales commits and the Hyperdrive budget ([#312](https://github.com/Xmanuel01/seramet-connect/issues/312)) after it. A disconnected PC can only be connected again after its app data is removed. Next step: owner approves a SHADOW hub at one branch, then the on-site till drill (KI-P5-WINDOWS-INSTALLER-UNVERIFIED, KI-P6-POS-HUB-BROWSER) before the production refusal is lifted. Acceptance: the release exists, the downloaded file matches its `.sha256`, and it installs on a branch PC. Owner decision 2026-12-27: the emailed activation code should also switch on offline sales. Not done: the code activates the branch and PC only. Prerequisites: the till drill on a real Windows PC with real printers (power cut, 24 h and 72 h outage; R-4), then removing the production refusal in `authority.ts`, setting `HYBRID_INGEST_ENABLED`, and letting activation grant the sales stage (`progressive-deployment.ts`). Acceptance: the drill's sales, cash and stock match the cloud exactly, with evidence recorded here. Update 2026-12-28 (branch from `f1ba00e5`): the owner asked for offline sales at the test restaurant. A manager's switch in the Windows app dialog now moves an approved branch's sales to its PC and back; approval is the owner's Worker variable `HYBRID_OFFLINE_SALES_BRANCHES`, one branch at a time ([trial](hybrid/phase-6/OFFLINE_SALES_TRIAL.md)). The production refusal remains only for a PC granting itself a branch. A real-browser run (order, bill, cash; internet cut; browser and service killed and restarted offline; reconnect; hand back) passes, as does the same journey on PostgreSQL. It found and fixed: production could never leave DEVELOPMENT, an idle PC took up to 5 minutes to hear a change, Invoices did not open offline, and the guest-order alert covered Place Order and Bill offline. Still open: the variable is not set, and nothing has run on a physical PC with a printer. Update 2026-12-28 (PR #452, not released): the owner opened offline sales to every restaurant, so the variable is gone. Next step: the trial on the HP, still required evidence that a real PC and printer work.
- KI-453-SWITCH-ON-NOT-NOTICED (fixed in [#453](https://github.com/Xmanuel01/seramet-connect/pull/453), 2026-12-28, P2, offline sales). Found when the `offline-sales` check failed once in 14 runs at `2e7f25bc`. After "Turn on offline sales", the till learned that the branch sells through the PC only at its next connection check, up to about a minute later, so the PIN box came late (measured: 44 to 55 seconds unless the switch happened within 3 seconds of start-up, under 1 second with the fix). The switch (`src/components/app/WindowsAppDownload.tsx`) now makes the till check at once, and a forced check no longer reuses the answer of an older one still under way. Evidence: `scripts/test-offline-sales-browser.ts` switches on more than 3 seconds after start-up and allows 10 seconds for the PIN box; `src/lib/hybrid-hub-client.test.ts`.
- KI-448-HUB-PRINTING (fixed in PR #448, 2026-12-28, P1; a real USB printer is still to do). Found when the owner said the HP has a USB printer; the offline test had printing switched off. While a PC held the branch: bills and receipts asked the cloud first, so none printed without internet (`src/lib/seramet-print-service.ts` `submitToInstalledBridge`); a printer still marked ACTIVATION_PENDING, as the Printers page leaves it, was ignored (`src/local-runtime/print-service.ts`); the cloud held every printed kitchen ticket for review as STAFF_UNKNOWN (`src/server/hybrid-ingestion.ts`); tickets showed UTC time; the set-up check never found a Windows printer, because its name was passed as a word after `-Command` (`src/local-runtime/onboarding.ts`). Evidence: the "offline-sales" browser check, `offline-sales.integration.test.ts` on SQLite and PostgreSQL, `scripts/smoke-windows-printer.mjs`. Acceptance: the trial's bills, receipts and tickets print once each on the HP.
- KI-448-DEVICE-RULE-OFFLINE-SWITCH (P3, 2026-12-28, offline sales, fix in the implementing PR, not released): with a rollout rule that switches `cloud-ingest` off for one PC, turning offline sales on said "starting" until the grant lapsed, because `src/server/offline-sales-api.ts` checked the branch and not that PC. Found by the Codex review of PR #448 at `73727e44`. The branch kept selling online, and only a rule set for a single PC causes it. Evidence: "refuses at once when this PC is switched off by its own rule" in `offline-sales.integration.test.ts` on SQLite and PostgreSQL.
- KI-448-NO-INTERNET-AT-A-CLOUD-TILL (P1, 2026-12-28, POS, partly fixed in the implementing PR, not released). Owner's photos, Mona Ngong on the HP, 18:55 Africa/Nairobi. (1) "Checking prices…" stayed on Place Order with Wi-Fi but no internet: the menu request had no time limit, and after a failure nothing asked again until the window was focused or two minutes passed (`src/hooks/use-operational-menu.ts`). Now 15 s, then "Reconnect to order", and a new read as soon as the connection is back. (2) "Verify this device session online before queuing further commands" now says offline sales aren't on for this till. (3) An online slip was slow; PR #449 covers the bridge. The branch PC started PowerShell for every slip and now keeps the bridge's helper open (`src/local-runtime/print-service.ts`, runtime 0.5.6). (4) "Couldn't prepare this document" on INV-00014 was the +254 fault fixed by PR #447. (5) Offline sales needed each branch listed in a Cloudflare variable. The owner opened them to every restaurant, present and future (2026-12-28), before the trial on a real PC had passed; the list is gone, and a manager still turns it on per branch. Ngong can't sell without internet until its own PC is connected and offline sales are turned on there; the only connected PC belongs to the test restaurant. Evidence: `tests/e2e/pos-stability.spec.ts` ("Wi-Fi without internet"), `scripts/smoke-windows-printer.mjs`. Acceptance: the trial passes on the HP, and a slip starts printing within about a second.
- KI-448-HUB-PRINT-PLAIN (open, P3, 2026-12-28, owner: printing). Prints from the branch's PC have no logo, no image-mode layout and no M-Pesa QR, and every receipt says "Tax validation pending", also where eTIMS is not used. The PC draws text only and does not know the branch's eTIMS state. Next step: wire `encodePrintDocument` and the stored logo into `src/local-runtime/print-service.ts`, and copy the eTIMS state down. Acceptance: the same receipt online and offline differs only in its tax lines.
- KI-406-WINDOWS-APP-NO-ICON (2026-12-27, Windows installer, Low, fix in the implementing PR): after installing 0.5.0 on a real restaurant PC the owner could not find Seramet, because the runtime is a background task with no window or shortcut. 0.5.1 adds a Seramet icon to the desktop and Start menu (`configure-runtime.ps1`), says so on the installer's last page and in the download dialog, and removes the icon on uninstall. Acceptance: `scripts/smoke-windows-installer.mjs` passes on Windows, including the upgrade from the published 0.5.0, and the owner opens Seramet from the icon on that PC.
- KI-406-WINDOWS-NO-REAL-APP (2026-12-28, Windows installer, Medium, fix in the implementing PR): after installing, the owner still could not find a Seramet app, because the icon was a web link that opened the browser and Windows does not list such links as apps. 0.5.4 adds `Seramet.exe`, Seramet in its own window, which asks on first start about pinning, opening at sign-in and location. Not covered: a physical till, and the pin question on Windows 10 and 11 (the automated check runs on Windows Server). Acceptance: `scripts/smoke-windows-installer.mjs` passes on Windows, and the owner finds, pins and signs in to Seramet on that PC.
- KI-406-WINDOWS-PIN-APPROVAL (2026-12-28, Windows app, Low, open; needs the owner): Windows refused the app's request to pin itself: "Feature com.microsoft.windows.taskbar.pin is not available" (Windows 10.0.26100, "Windows runtime installer" check on `c9f57c85`). It is a limited feature Microsoft grants per publisher. Impact: people pin Seramet by hand; the first start offers to show how. Whether a Windows 10 or 11 PC answers the same is not tested. Next step: the owner asks Microsoft for the feature once the app is code-signed (KI-P5-INSTALLER-UNSIGNED), then the granted token is added. Acceptance: choosing to pin shows Windows' own question and the icon stays on the taskbar.
- KI-406-DOWNLOAD-404-DURING-RELEASE (2026-12-27, Windows app download, Low, fix in the implementing PR, not released): merging a new `LOCAL_RUNTIME_VERSION` puts the site live before its installer exists, so **Download for Windows** opened GitHub's 404 page for the owner on `c6d90e39`. The site build started at 14:56:50 UTC; the 0.5.1 release was published at 15:01:30 UTC, and the link then returned the file with a matching SHA-256. Source: `src/lib/windows-runtime-download.ts`, `.github/workflows/windows-runtime-release.yml`. Attempted: waiting only. Impact: a few minutes without a download at each release, longer if the release job fails; installed PCs are unaffected. Seen again on 2026-12-28 with 0.5.4 (site live 13:51 UTC, installer published 13:58 UTC). Fix: the button goes through `/__seramet/download/windows`, which offers `previousWindowsRuntimeVersion` while GitHub answers 404 for the new one. Raise that constant with each version. Acceptance: the button downloads a working installer throughout a release, and keeps the previous version if the new one fails to publish.
- KI-406-UPGRADE-PRINT-BRIDGE-LOCKED (2026-12-27, Windows installer, High, fix in the implementing PR): upgrading a real restaurant PC from 0.5.0 to 0.5.1 stopped at "Error opening file for writing: SerametPrintBridge.exe". The installer stopped the hub but not the printer service, which runs from the same folder after the next sign-in; stopping there also left the hub closed. The Windows check missed it because the service never ran there. 0.5.2 closes the service, replaces it and starts it again for the same user (`installer/windows/print-bridge.ps1`), restarts both if the upgrade fails, and closes it on uninstall. Workaround for 0.5.1: end SerametPrintBridge.exe in Task Manager, choose Retry, then sign in to Windows again. Acceptance: `scripts/smoke-windows-installer.mjs` upgrades 0.5.0 and 0.5.1 with the service running, and the owner upgrades that PC to 0.5.2 without the error.
- KI-406-CONNECT-PC-UNREACHABLE (open, high, 2026-12-27, module hybrid sync / connect-PC dialog; inspected `4c5f57b8` and read-only production data). Nobody can connect a branch PC in production yet, for two verified reasons. (1) `registerSyncDevice`, sync authentication (`src/server/hybrid-sync-store.ts`) and the rollout API (`assertActiveBranch`, `src/server/hybrid-rollout-api.ts`) require `branches.lifecycle_state='ACTIVE'`; every production branch is `CONFIGURING`, because only the go-live transition sets `ACTIVE`, and the pilot restaurant's go-live is blocked by `VERIFIED_BACKUP_AVAILABLE` (no override) and three testing checks. (2) Allowing a branch needs `platform.tenants.provision` and an entry in `SERAMET_PLATFORM_ADMINS`; no production role holds that permission, and whether the variable is set was not checked. Impact: the dialog stops at "isn't allowed to connect a PC yet". Attempted: found by reading code and data; nothing changed in production. Tests missed it because the fixture branch is `ACTIVE`. Next step: owner completes go-live for the pilot restaurant, or decides that copy-only sync may run for `CONFIGURING` branches; owner names the platform administrator and authorises that grant. Acceptance: on the pilot branch an authorised person allows it, connects a Windows PC, and all onboarding steps pass with the hub in SHADOW. Update 2026-12-27: the owner replaced go-live with an activation code emailed to the restaurant (`src/server/branch-activation-api.ts`). The right code makes the branch `ACTIVE` and adds its copy-only `cloud-sync` rule, so neither go-live nor a platform administrator is needed; a platform switch-off still wins. Proven in `branch-pc-setup.integration.test.ts` from a `CONFIGURING` branch with no rollout record. Stays open until merged and a real branch connects a PC. Existing go-live columns, history and permission codes stay in the database, unused.

### FIN-408: Ngong could never close a day; tables, cart removal, merge-back and voids

- **Old drawer:** a drawer opened on an earlier day and never ended stopped every later close ("Another active cashier session"). Period Close only listed the chosen day's drawers, and End Shift appeared only with two or more open drawers, so no screen could end it. Period Close now lists drawers left open from earlier days with **Count and end** for supervisors. The refusal names the drawer and the day it was opened.
- **Merging a split bill back:** each split part carries every item, so the merged invoice repeated line ids and the save was refused as a concurrent change. Lines are now merged once by id. A refused merge now says why (payment already taken, or payment still confirming).
- **Voids:** split and merged invoices were refused outright. A split bill can now be voided as a whole from any open part, which voids every part and cancels the order. Single items need the parts merged back first. A merged invoice can be voided whole or by item, which reissues a corrected invoice.
- **Tables:** a table frees itself once every live bill for its orders is paid. **Clear table** on the tables screen frees a table by hand, with a reason, without touching its orders or invoices (`tableReleasedAt`, audit "Cleared table").
- **Till cart:** sent items could only come off while no unsent items were in the cart, only before the kitchen started them, and never the last item. Now any sent item can be removed with a reason. Removing the last one cancels the order and keeps unsent additions as a new cart. **Clear cart** (two taps) empties a new cart, or drops unsent additions from a saved order.
- **Open:** a drawer that holds cash from a later day (Ngong's Dec 15 drawer holds a Dec 24 sale) still can't let its own opening day close ("drawer spans accounting periods").
- **Split:** the only way to split was typing amounts by hand. Each part copied every item on the table, so a guest's bill listed everything at a smaller total. Split now offers **Split evenly** (odd cents to the first people), **By item** (each person takes whole items; tax and charges follow the items; the server works out the amounts), and **By amount**. Item parts list only their own items. Amount parts print as one "Share of INV-…" line and still keep the items so they can be merged back. A bill waiting for a payment to confirm says so when a split is refused. The day report counts item parts like any bill.

### KI-424-THERMAL-HEADER-AND-LOGO — 2026-12-26, medium, candidate / physical acceptance pending

Owner photo and request: [#424](https://github.com/Xmanuel01/seramet-connect/issues/424),
follow-up to KI-413-RECEIPT-LOGO-EDGES / KI-413-TEXT-MODE-BOLD-PAY-LINES. The duplicate
receipt has broken fine logo lettering and a small restaurant heading, title, total,
till and footer. The photo appears consistent with text mode; the active printer
configuration, installed bridge version and deployment were not inspected. Main
`5e8c0632ea961edf6ffc9bdd6f1a3dba8bbc9fda`: `printing-core/receipt-logo.mjs:185-200` had a fixed
160-dot height; `local-print-bridge/escpos-encoder.mjs:45-77,168-190` enlarged document
titles and bolded totals/till/thank-you when emphasis is enabled, but only bolded the
first line, so a duplicate banner took that treatment instead of the restaurant
name. The image-mode styles already use large bold name/title and bold totals/pay
and thanks; they remain unchanged for backward-compatible rendering.

Candidate: compact/standard/large print size plus balanced/enhanced thin-stroke ink,
saved with branch/company logo metadata under the existing authorized logo API; old
logos retain their prior standard dimensions/pixels until settings are saved. Preview
uses the same prepared bitmap and 58/80mm paper caps. Enhanced mode connects isolated
one-dot gaps and modestly reinforces fine strokes; it cannot recover missing original
artwork or guarantee a physical thermal head's output. Text-mode bridge 3.9.0 enlarges
the restaurant heading before the financial title, including duplicate copies, using
double height when double width would wrap; body, financial content, and explicit
emphasis opt-out remain unchanged. Local runtime shares that encoder. No database
migration or financial change.

Acceptance: 51 local Node bridge tests passed, including actual ESC/POS/emulator
heading and payment/thanks assertions at both widths; exact logo helper probe passed
legacy defaults, compact/standard/large, thin-stroke repair and paper/size caps.
Full app typecheck/lint/Vitest, settings E2E, bridge installer build/publication and
physical test on Westlands 80mm are pending. Scope and authorization remain unchanged.
Check installed bridge version, enable bold headings on the actual printer, save
desired size/ink, and print a non-financial test bill and a duplicate receipt with the
operator. If fine logo parts are absent from the stored 1-bit bitmap, re-upload a
clean high-contrast source; TD-330-LOGO-ASSET remains open. See PRR-424.

### KI-424-TEXT-WIDTH — 2026-12-26, medium, candidate / physical acceptance pending

Owner follow-up to #424: the 80mm receipt has excessive side margins and long item
names need more room. Inspected PR #425 head `a62fdbfe5e20d0de0396beeb70467c9c64c4fff0`:
`src/printing/documents/shared.ts:29-31` used 42 columns; the 48-column Font A encoder
`local-print-bridge/escpos-encoder.mjs:169-173` indented three characters. The item cell
was flexible but constrained to 13 columns. Candidate negotiates a 42–46 column
per-printer setting (45 recommended, 16 item columns); the server renders the whole
bill, invoice, receipt, test and duplicate to that width, and the signed bridge
profile derives the matching indent. 45 has one blank column on the left and two on
the right inside the 48-column printable area. A reported WIDE_TEXT feature is
required; older bridges, raster paths, 58mm and kitchen tickets retain their
existing layouts. Compatible 80mm fallback routes use the smaller selected width.
Saved width uses existing branch printer JSON and authorization, no migration.
Existing offline/local-runtime receipt templates and queued jobs are not changed;
evaluate a separate local-runtime rollout with queue compatibility if needed.

Validation: 52/52 bridge Node tests passed, including CP437 edges and each width;
isolated actual approved template probe passed 15 bill/invoice/receipt renders,
unchanged rich layouts and 58mm, longer names and aligned amounts. The non-QR
probe used extension-resolved TypeScript and an unused fail-fast QR dependency
placeholder; no full app environment was available. Added app render and API
negotiation/persistence regression tests, pending CI. Physical acceptance: save
45, print a test receipt with a long product and verify neither side clips; select
42–44 if the driver/printer has a smaller printable area. Verify old bridge fallback,
duplicate receipt and settings save/reload before release. See PRR-424.

### KI-422-invoice-settlement-display — 2026-12-26, medium, implementation in review

Owner report and tracking: [#422](https://github.com/Xmanuel01/seramet-connect/issues/422).
Inspected main `5e8c0632ea961edf6ffc9bdd6f1a3dba8bbc9fda`,
`src/routes/invoices.tsx:422-437,1035-1039,1086-1107` and
`src/components/app/ui.tsx` (status tones). Marketplace receivables were neutral,
cash-due invoices had the same badge, and settlement text repeated the provider and
amounts. This obscured collection priorities. The candidate uses a display-only status
from the existing marketplace/custody balances, shows unconfirmed or missing evidence
as pending, and renders a shared compact two-part settlement card on desktop and
mobile. Paid is shown for a marketplace invoice only when its receivable is confirmed
settled and neither leg remains due. Stored invoice payment status, status filters,
outstanding totals, accounting, collection actions and permissions are unchanged;
the legacy Paid/Unpaid filters still use the stored invoice status (not the display
label), so filter parity for fully settled marketplace invoices is outside this UI task.
Acceptance: verify provider-only, cash-only, split and partial/full collection, matched
payout, missing balance, direct payment, and void; verify both responsive layouts and
the status tone. The local Node probe of the exact presentation helper passed nine
marketplace cases and seven ordinary statuses. The repository clone was unavailable
in this session (TLS certificate-chain error); full lint, typecheck, Vitest, build,
and visual checks are pending repository CI/staging review. See PRR-422.

Owner follow-up on the same invoice screen (2026-12-26): remove the Delivery log
panel and its page-local, eight-entry history from both layouts. The invoice
preview, A4 PDF, email and WhatsApp actions remain. Server-side delivery and audit
records are out of scope and untouched. The desktop/phone invoice browser test
now checks that this panel is absent and all four actions remain visible.

Owner follow-up [#430](https://github.com/Xmanuel01/seramet-connect/issues/430),
2026-12-26 — `KI-430-INVOICE-COLLECTION-FILTER` (medium, candidate).
On main `fab89cc68964f3670808379bcb72a80af23dc18a`, `src/routes/invoices.tsx:345-361`
and `src/server/documents-api.ts:113-140` still grouped invoices by stored
payment status/paid amount, so a confirmed marketplace credit appeared under Unpaid.
The candidate aligns both operational filters: marketplace credit with no
outstanding customer/courier collection belongs to Paid; split and cash-only
invoices remain Unpaid during any remaining collection; unresolved or
disputed evidence without a known remaining collection belongs to Pending.
The server classifies using tenant/branch/date-scoped authoritative receivable
and custody records before pagination (including terminal records outside the
till working set); local complete evidence takes precedence for immediate and
offline changes, and incomplete local evidence falls back to a server row.
Voids appear only in All; ordinary direct payments remain governed by their actual
status/amount. Invoice payment status, paid amount, outstanding, journals,
provider reconciliation, receipts and collection actions are not changed.
25 targeted document API, actual marketplace collection, ordinary accounting and
document query tests passed; typecheck and targeted ESLint passed on the reconstructed
current runtime source tree. See PRR-430; no production verification or deployment.

### KI-426-INVOICE-SUCCESS-NOTICE — 2026-12-26, low, candidate / browser acceptance pending

Owner photo and request [#426](https://github.com/Xmanuel01/seramet-connect/issues/426): the green confirmed invoice
collection banner stays on the Invoices page until manually dismissed. Verified
on main `d68981dd7bc33817298516b41b66f892ec353eaa`: `src/routes/invoices.tsx:200,924-934`
stores a string notice and clears it only through Dismiss. No payment or financial
data is affected. The candidate uses a four-second timer per success occurrence
(including identical repeated messages) with cancellation on replacement, manual
dismissal and unmount. Warnings, uncertain-payment messages and receipt/change
dialogs remain unchanged.

Isolated Node probe of the exact timer block with mocked hooks/clock passed
expiry, repeated identical message, manual dismissal and cleanup. Added
disposable Playwright acceptance to `tests/e2e/invoice-split.spec.ts` exercising
the shared confirmation banner and verifying it disappears while the warning
remains. Full CI/browser result pending; no production test or deployment.

### KI-428-DEVICE-PREVIEW — 2026-12-26, medium, candidate / device acceptance pending

Owner report [#428](https://github.com/Xmanuel01/seramet-connect/issues/428): invoice
preview differs from the thermal receipt and saved changes are not visible. Verified
on main `fc05b1f73526919ba5a96b531ff3c72530c48d9a`: Invoices and Receipts
render the rich document preferentially even when the assigned printer is text-mode;
the preview does not retrieve the saved logo or printer layout profile. Width and
bold controls are hidden in advanced settings, and text heading size is not configurable.
The candidate previews the authoritative encoded device output for invoices, receipts
and financial test jobs using the assigned printer, actual compatible bridge features,
logo and rendering profile. The dedicated endpoint is authenticated, branch-scoped,
and read-only: no delivery grant, reprint authorization, payment QR creation or eTIMS
submission. An existing QR or fiscal signature can appear; otherwise the preview
explains that it is pending. Receipt previews show the original, not a logged copy.
Text printer font shapes are simulated, not a photograph of printer firmware output.
The separate text heading size is optional and feature-negotiated with bridge 3.10.0;
image-mode uses its existing font control. Offline/local runtime layout and kitchen
sample templates are not changed. Physical acceptance and full CI remain required.
53 exact bridge tests and 26 print API tests passed (including preview parity and
read-only assertions). Typecheck and targeted ESLint passed on a locally reconstructed
current runtime source tree; full exact-head CI and real device acceptance remain pending.
See PRR-428.

## KI-432-REVERSAL-BEFORE-RECORD — 2026-12-27

- **Status:** medium; fixed in the candidate for [#432](https://github.com/Xmanuel01/seramet-connect/issues/432) (PR #433), not released. Owner: payments.
- **Seen:** `daraja.test.ts` failed on `256555e8` with "The original refund receipt is unavailable". The candidate's stricter receipt check ran only when recording the M-Pesa result, after the reversal had been sent. `f682d0bd` corrected the test's refund, which had no receipt, but left that order.
- **Impact:** M-Pesa could pay a refund that Seramet then refused to record. Refunds requested in the app always carry a receipt, so this needs an older or damaged record; no live case was looked for.
- **Fix:** `refundPieces` (`src/payments/refund-payout.ts`) is checked by `buildOrganizationRequest` before the reversal is sent and again when it is recorded. An older refund without a receipt uses the invoice's only receipt; with more than one it is refused.
- **Evidence:** `src/integrations/payments/daraja/daraja.test.ts`, `src/payments/refund-eligibility.test.ts`. Provider acceptance is still pending under PRR-432.

## KI-432-INVOICE-OVERVIEW — 2026-12-26

- **Status:** candidate implemented, production acceptance pending ([#432](https://github.com/Xmanuel01/seramet-connect/issues/432)).
- **Cause:** Invoices mixed amounts still owed by delivery apps into Outstanding, and summary cards were reduced from filtered/paginated rows. Marketplace collections were omitted from Paid.
- **Fix:** one scoped server classification for row balances, Receivables filtering, and date/branch summary aggregation. Outstanding is customer/rider money due; Receivables is unsettled marketplace credit; Paid is settled invoice value (marketplace gross before fees). A split invoice may have both types of debt. Unknown amounts are flagged; local-only figures are labelled until the server responds. No ledger changes.
- **Acceptance:** verify all three buckets with split and partial collections, a provider payout, voids and branch/date isolation; filters/search must not alter summary totals. Production UI and provider evidence remain unverified.

## Full-day test, 1,200 orders — 2026-12-30 ([#461](https://github.com/Xmanuel01/seramet-connect/issues/461))

**Live since 2026-12-31 06:31 EAT** ([#466](https://github.com/Xmanuel01/seramet-connect/pull/466), owner approved
`79de23c4`, merged as `3cf69914`): the rows marked "candidate" are released. All others are open.
Owner-requested test, report only at the time. Tested at
`a99040fea65b90f7cf16fa584ac0d398a0a1c623` on a private SQLite copy with Ngong's menu, prices, channels,
tables and role permissions; no test order was placed on production. #460 was merged during the test and was
not tested; it does not change the files named here. Sales, VAT, tenders, deliveries, drawers and the day close
matched an independent ledger exactly. "Live" means a read-only query of production.

| ID | Severity | Verified finding | Next step and acceptance |
| --- | --- | --- | --- |
| KI-461-REFUND-NO-APPROVER | High (configuration) | Live: only Account Owner holds `payments.refund.request` and `.approve`, there is one owner, and approval needs a different person, so no refund can complete. Supervisor also lacks `orders.cancel` and `cash.adjust`. | Owner decision on Supervisor permissions; warn when no eligible approver exists. A supervisor request approved by the owner reaches COMPLETED. **Open:** owner to give Supervisor the three permissions in Settings, Roles after release. Candidate wording on Refunds explains the blockage. |
| KI-461-RIDER-CLOCK-IN | High | `assignDeliveryRider` (`src/lib/seramet-repository.ts` L763) and `src/routes/delivery.tsx` L205 read `state.attendanceRecords`; the clock-in mutations that write it return 410 and punches go to `employee_attendance_sessions`. Riders from `addRider` are not users and cannot be punched. | Read the authoritative sessions; give riders a clockable identity. A clocked-in rider can be assigned and delivers an order. **Candidate:** `setRiderDuty` (permission `delivery.dispatch`) marks a roster rider on or off duty on Deliveries, Riders; Deliveries and `assignDeliveryRider` share `src/delivery/rider-duty.ts`. The legacy clock-in mutations stay disabled. Lasts for the calendar day. |
| KI-461-HOME-MEMORY | High | `localHour` (`src/lib/dashboard-financials.ts` L36) builds an `Intl.DateTimeFormat` per order for each of 24 hours: 31,126 per calculation at 1,200 orders. Orders to Home reached about 4 GB and crashed Chromium. Reusing formatters held it at 680 MB. Measured on the dev build; production build not measured. | Compute each order's hour once with a cached formatter. Home survives a 1,200-order day and month on a phone. **Candidate:** one cached formatter per time zone (`src/lib/business-date.ts`) and each order's hour worked out once. Home opened three times with 1,200 orders without a crash, at about 790 MB on the dev build. |
| KI-461-REUSED-REFERENCE | High | `assertUniqueReference` (`src/payments/payment-orchestrator.ts` L2170) returns early without a `providerConnectionId`, so a typed M-Pesa code paid three bills on screen. Live: two payments on 2026-12-29 share a reference. One-letter codes are accepted. | Check uniqueness per tenant and method without a connection; validate M-Pesa format. The second use is refused. **Candidate:** a typed code pays once per payment method; M-Pesa codes need ten letters and digits on live requests. Offline replays are checked for repeats, not for length. **2026-12-31, owner decision, live since 07:38 EAT (#469, owner approved `ce41e43c`):** typing ten characters is too slow for a busy till, so the last three are enough (`src/payments/payment-reference.ts`). An M-Pesa code under six characters is refused again for 24 hours only, since other payments end the same way; longer ones never pay twice. Residual until M-Pesa is reconciled automatically: a whole code on one bill and its last three on another are not recognised as one payment. Before connecting M-Pesa, match a short code to the notification by its ending: today only a whole code matches. |
| KI-461-CLIENT-PRICE | High (security) | `upsertAndSendKitchen` accepts altered unit price and total, unknown product, inactive or unknown channel, dine-in without a table, empty orders, quantity 0, 1.5 and 10,000. Needs an altered request; the till blocks price edits. Extends TD-011. | Server derives price, VAT and channel rules and refuses mismatches. **Candidate:** `src/server/live-sale-guard.ts` checks item, price, quantity, channel and table, and derives VAT and total. Offline and branch-till sync keep recording sales as made. 0 of the live Ngong order lines on record would have been refused. |
| KI-461-FINANCE-DOUBLE-COUNT | High | `management-intelligence-service.ts` L790 sums every invoice whatever its status, so SPLIT, MERGED and VOID count again: KSh 226,040 too much in the test. Live 2026-12-24: 15,850 instead of 13,050. | Exclude those statuses and recalculate past periods. Finance equals End of day. **Candidate:** those statuses are excluded, also from Receivables. Stored past days need a recalculation after release; the hourly job only covers the current day, week and month. |
| KI-461-UBER-OWN-RIDER | Medium | `recordManualAppOrder` (`src/payments/manual-app-order.ts` L170) always sets PROVIDER_DELIVERY, though Ngong's Uber channel has fulfilment RESTAURANT. | Use the channel's fulfilment. |
| KI-461-CANCEL-OPEN-BILL | Medium | `cancelOrder` on a billed order leaves the bill OPEN, and it can be paid. | Void the unpaid bill in the same command. **Live since 2026-12-31 12:49 EAT (#474, owner approved `cdf55595`):** cancelling a billed order now follows the void rules (`src/lib/void-order.ts`): the unpaid bill is voided, a shared bill is reissued for the other orders, and it is refused once money was taken or the day is closed. A read-only check found no such open bill in production. |
| KI-461-PUBLIC-PROFILE | Medium | No code outside a seed script inserts `public_branch_profiles`, so QR and guest booking return 404. Live has 0 profiles. | Setup screen, or hide the pages. |
| KI-461-RECEIVABLES-200 | Medium | `ReceivablesPage` (`src/finance/FinancialReports.tsx`) totals only the first 200 rows. | Server-side total. |
| KI-461-MPESA-OVERPAY | Medium | `settle` caps the amount at the balance and does not record or warn about the rest. | Warn and record the excess. **Live since 2026-12-31 12:49 EAT (#474, owner approved `cdf55595`):** see `IR-461-OVERPAYMENTS` in the roadmap. |
| KI-461-ZERO-WHILE-LOADING | Medium | Home, Invoices, Pending and Payments show 0 before data arrives. | Loading state. |
| KI-461-APP-NUMBER-SYMBOLS | Low | `#ABC 12` is accepted after `ABC12`. | Normalise before comparing. |
| KI-461-APP-MONEY-LABELS | Low | App receivables are paid on Reports, unpaid on Payments and not outstanding on Invoices. | One label. |
| KI-470-MORNING-QUEUE | High | Live, read 2026-12-31 at `3cf69914`: about 465 `MENU_IMAGE_SEARCH` jobs wait in RETRY_PENDING and restart around 00:00 UTC. `scheduleDurableWork` (`src/server/workers.ts` L786) sends every due job to the one queue again each minute. Finance recalculation, end-of-day totals and summary dispatch then started 13 to 99 minutes late (00:00 to 08:00 UTC on 30 and 31 December) and under 2 minutes late otherwise. Between 00:00 and 03:59 UTC on 30 December no other job finished. Present before #466. Most wake every minute or two, run for about four seconds, find the provider cooling down and wait again, which uses up the queue. | Give photo searches their own queue or a small share per minute, and do not resend a job already queued. With 500 photo jobs due, other jobs start within 2 minutes. Status: Candidate, 2026-12-31, #471: `scheduleDurableWork` sends other work first and at most four photo searches a minute; new batches are spaced ten seconds apart. Not yet confirmed live. |

Hypotheses, not verified: Production's "response does not match the selected branch" may come from the test copy.
Not covered: printers, provider connections, email, offline, guest pages, stock and recipes with data.
