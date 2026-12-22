# Full trading day to end of day: certification, 2026-12-21

Issue [#398](https://github.com/Xmanuel01/seramet-connect/issues/398). Base inspected: `main` at `47967d91`. The candidate is the PR that adds this file.

## Verdict

**Seramet can trade a full day at one branch and close it at end of day, with figures that match every sale and payment, once this PR is merged and deployed.** Two limits apply:

1. **Day close with delivery-app orders.** On `main` at `47967d91` a branch that took any delivery-app order the app collected for (Glovo, Uber Eats, Bolt, entered by hand) **cannot close the day**. The served order never leaves `SERVED`, and the close refuses with `OPEN_ORDER` (KI-398-APP-ORDER-BLOCKS-CLOSE). This PR fixes it. Production stays affected until the fix is deployed. Live read-only check: Ngong's 15 Dec Glovo order `ORD-00001` is in this state.
2. **Non-cash refunds.** Only cash refunds can be paid out today. M-Pesa, card and bank payments are never marked settled, so a refund on them is refused (KI-398-NONCASH-REFUND-BLOCKED). The day still closes. This needs an owner decision.

This certifies the server commands and the closing record. It does not cover the following:

- Browser screens.
- Printers.
- Live M-Pesa, card or Glovo provider traffic.
- A multi-branch day.
- Production. Per AGENTS.md, no synthetic transaction was made on production. The only production access was one read-only `SELECT` of Ngong order statuses.

## What was run

`src/server/full-day-simulation.test.ts` runs one branch through a whole Friday. It uses the same server commands the till, kitchen screen, Invoices, Refunds and Period Close send, through `D1AuthoritativeTransactionRepository.commitMutation` with the invoice ledger required, as in production. It runs twice:

- **SQLite test adapter** (`createMigratedTestDatabase`).
- **Compiled PostgreSQL schema through the production adapter** (PGlite + `compileSqliteMigrationForPostgres` + `PostgresD1Database`, as in `hybrid-sync-postgres.test.ts`).

### Branch setup

- KES, Africa/Nairobi, cutoff 00:00.
- 16% VAT included in prices, set at business level.
- Cash, M-Pesa and Card.
- A Glovo channel (`MARKETPLACE`, paid through the app, receivable mapped).
- Approved account mappings.
- Two cashiers, a chef and a supervisor.
- A generic 20-item Swahili menu, with kitchen and bar stations.

### The day

Business date 2026-12-18. The clock is simulated; a fixed seed makes every run trade the same day.

| Time            | What happens                                                                                                                                                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 07:00           | Morning cashier opens a drawer with KES 5,000 float                                                                                                                                                                               |
| 07:00–22:59     | 169 orders on a breakfast / lunch / dinner demand curve: dine-in, takeaway and Glovo. Each order is cooked per station, served, billed and paid. VAT is sent exactly as the till computes it (`vatTotals` + `posInvoicePricing`). |
| through the day | 5 orders cancelled before cooking; 4 line voids on issued invoices (corrected invoices issued); 6 split bills (M-Pesa + cash); 2 merged bills; cash paid with change                                                              |
| 10:00           | Paid out KES 1,200 (charcoal and gas)                                                                                                                                                                                             |
| 13:00, 20:00    | Safe drops KES 75,000 and KES 78,000                                                                                                                                                                                              |
| 14:00           | Full cash refund (KES 1,050), requested, approved and paid out                                                                                                                                                                    |
| 15:00           | Shift change: the supervisor counts and closes the morning drawer; the evening cashier opens with KES 3,000                                                                                                                       |
| 21:00           | Part cash refund (KES 300)                                                                                                                                                                                                        |
| 23:30           | Supervisor counts the evening drawer and closes the business day                                                                                                                                                                  |
| 23:45           | A sale on the closed date is attempted                                                                                                                                                                                            |
| 07:05 next day  | Drawer opened; a new order is placed                                                                                                                                                                                              |

The test keeps its own ledger from the order lines and the amounts it hands over. It never reads its expectations back from the system. Every closed-day figure is asserted against that ledger.

## Results

Both engines produced identical figures.

| Figure                              | Test's own ledger |                                            Closed day | Result            |
| ----------------------------------- | ----------------: | ----------------------------------------------------: | ----------------- |
| Sales invoiced (incl. VAT)          |    KES 398,400.00 |                                        KES 398,400.00 | match             |
| VAT                                 |     KES 54,951.71 |                                         KES 54,951.71 | match             |
| Taken at the till                   |    KES 387,800.00 |                          KES 387,800.00 (collections) | match             |
| Owed by Glovo (12 orders)           |     KES 10,600.00 | KES 10,600.00 outstanding, 12 received / 12 fulfilled | match             |
| Cash                                |    KES 174,925.00 |                                        KES 174,925.00 | match             |
| M-Pesa                              |    KES 180,625.00 |                                        KES 180,625.00 | match             |
| Card                                |     KES 32,250.00 |                                         KES 32,250.00 | match             |
| Refunds                             |      KES 1,350.00 |                                          KES 1,350.00 | match             |
| Expected closing cash, both drawers |     KES 27,375.00 |                                 KES 27,375.00 counted | variance KES 0.00 |
| Invoices / receipts / voids         |                 – |                                         167 / 155 / 4 | consistent        |

Expected closing cash = 8,000 floats + 174,925 cash − 1,200 paid out − 153,000 safe drops − 1,350 refunds = 27,375.

The other checks:

- **Closing PDF.** It renders 3 pages. Every figure above is printed, including "Safe drops (2) KES 153,000", "Paid out, refunds & other (3) KES 2,550" and "Owed by delivery apps (12 orders) KES 10,600".
- **Late sale after close.** It is refused: "The authoritative business date is closed; reopen it with permission and a reason". The closed figures are unchanged.
- **Next morning.** The order is filed under 2026-12-19.
- **Open items.** None are left: no open bill, no open drawer, no pending refund.

Server time per command, 1,097 commands:

| Engine              |   p50 |   p95 |    max | close day |
| ------------------- | ----: | ----: | -----: | --------: |
| SQLite              | 30 ms | 62 ms |  94 ms |     85 ms |
| PostgreSQL (PGlite) | 56 ms | 99 ms | 133 ms |    126 ms |

These are in-process timings without network latency. They are not a production load figure; see `npm run test:load` for load tests.

To reproduce: `SERAMET_SIMULATION_OUT=<dir> npx vitest run src/server/full-day-simulation.test.ts`. This writes `full-day-<engine>.json` and the closing PDF for each engine.

## Found and fixed in this PR

- **KI-398-APP-ORDER-BLOCKS-CLOSE (high).** Served app-paid orders blocked the day close.
  - `financialCloseReadiness` (`src/lib/financial-lifecycle.ts`) no longer counts an order with payment `PROVIDER_RECEIVABLE` and status `SERVED` as open. The money is owed by the app as a marketplace receivable. App orders still in the kitchen keep blocking.
  - `markOrderServed` now records `externalSource.completedAt`, as serving the last station already did. The marketplace day summary therefore counts these orders as fulfilled and no longer carries them forward as open.
- **KI-398-CLOSING-PDF-CASH-OUT (medium).** The 3-page closing PDF printed only one cash-movement type, so safe drops and refunds were hidden behind "more entries". It printed nothing for money owed by delivery apps.
  - Cash movements now print as safe drops plus everything else, in the same two lines.
  - A new "Owed by delivery apps" row appears under Outstanding obligations.
  - The timezone and closing-mode notes share a line, so the worst-case layout fixture still fits 3 pages (its last line moved from y=72 to y=96).

## Found and not fixed

See the register entries:

- KI-398-NONCASH-REFUND-BLOCKED (high, owner decision): no code path marks an M-Pesa, card or bank payment `SETTLED`, so `refundableReceiptMinor` always returns 0 for them.
- KI-398-VOID-VAT-ROUNDING (low): after a line void, the corrected invoice's VAT was KES 20.68 where the till's calculation for the same lines gives KES 20.69. The day's VAT still equals the sum of the recorded invoices.
- TD-011 update: VAT reaches the closed day only because the till sends it. The server does not apply the configured rule when no override is sent.
