# End of day: restaurant simulation

Tracking: [#382](https://github.com/Xmanuel01/seramet-connect/issues/382), [#289](https://github.com/Xmanuel01/seramet-connect/issues/289). QA owner: Seramet engineering. Started 2026-12-20; simulated 2026-12-21. Initial branch base: `02cbce874c70fbd3352e9381b7805b37a107a232`.

## Method

Accelerated local workflow tests, not an elapsed 14-hour load run. The browser creates a fresh Journey Grill restaurant (Westlands, Nairobi, KES), using local HTTPS auth and a local confirmation outbox. No Gmail delivery, live marketplace, real M-Pesa authorization, bank transaction, physical printer or production writes. Keep all local databases, activation material, owner email and screenshots out of Git. The separate command-level fixtures exercise database persistence, refunds, multiple cashiers, overnight sales and ledger balancing. Do not add the outcomes of different restaurants together.

- Browser: `npx playwright test --config playwright.journey.config.ts` (OpenSSL on PATH). Set optional `SERAMET_JOURNEY_OWNER_EMAIL` locally only. Each run gets its own database under `.seramet/journey`.
- Closing screen: `npm run test:e2e -- tests/e2e/daily-closing.spec.ts` using the disposable pilot fixture.
- Commands: `npx vitest run --maxWorkers=1 src/server/full-day-of-sales.test.ts src/server/end-of-day.test.ts`.
- Accounting: `npx vitest run --maxWorkers=1 src/finance/full-day-simulation.test.ts`.

## Report interpretation

Period close > Daily > End of day report. The live report is distinct from a closed revision. Fresh reads use the authenticated tenant and selected branch. Full days respect persisted business dates and branch-local cutoff. Partial ranges filter local timestamps including both boundary seconds; they do not set the date of a close. Invoices are grouped by issuance, payments by transaction date, shifts by opening date. Gross here means settled, marketplace-receivable or explicitly credit-backed invoice totals before returns. An outstanding invoice without a posted credit is not a credit sale. Closing snapshots can also contain open invoices. Use History for the frozen close.

Supplier payouts and petty cash are money out. A safe drop is an internal transfer, not an expense. Opening float and counts are not sales. Shortages are not offset by other users' overages. Posted returns use payout date. Voided invoices and receipts linked to void invoices are distinct. Current POS void rules prevent voiding paid invoices; paid returns use refunds. Provider carry-over is shown only for full business days. Excel contains all four tabs; Print uses the selected tab.

## Findings and validation

- **QA-382-navigation**, 2026-12-21, Medium, test harness, candidate correction. `tests/journey/full-day.spec.ts:113` on the initial base waited for a removed top-level Printers & devices control after successful onboarding. The test now opens Kitchen and printing > Printers and devices. Rerun reached till activation and created both tables. No production navigation change needed.
- **QA-382-datetime**, 2026-12-20, Low, browser harness, retest required. New `tests/e2e/daily-closing.spec.ts` range test used a noncanonical zero-seconds string that Chromium normalized, causing Playwright to reject the fill. Use minute-only form for zero seconds; keep server second precision. Acceptance: invalid range blocks export; custom range leaves closing date unchanged.
- **QA-382-resources**, 2026-12-21, Medium, local validation, investigation. Two overlapping Vitest/browser runs lost worker processes. The kitchen session also failed to fetch the local Vite client entry and could not display the sign-in keypad. No causal link or production failure established. Rerun each suite alone and retain independent CI as a gate; never treat partial worker output as passing.
- **QA-382-reconciliation**, 2026-12-21, High, report regression prevention. On the initial base `src/payments/refund-payout.ts` records an approved request and one or more operational payout pieces, and `src/lib/transaction-engine.ts` copies the parent lines to custom split bills. Naive aggregation would double returns or quantities. New report matches the completed request to its pieces and counts full split quantities once. The eight server sales scenarios passed on the initial branch with assertions against reopened state, including a KES 800 refund counted once and three rather than six portions for an amount split. Require the same checks on the release candidate.
