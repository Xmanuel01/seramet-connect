# Daily closing and financial periods

| Stage                     | Where | Phase 4 behaviour                                                                                                                                                                                                                                                                     |
| ------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local operational closing | till  | Phase 3 drawer and shift closing work offline (`closeCashierShift` is locally eligible).                                                                                                                                                                                              |
| Pending synchronisation   | both  | the till reports `pendingAfterBatch` with every upload; held and unverified counts are in the cloud.                                                                                                                                                                                  |
| Cloud reconciliation      | cloud | `POST reconciliation` per business date ([reconciliation](FINANCIAL_RECONCILIATION.md)).                                                                                                                                                                                              |
| Final financial closing   | cloud | `closeBusinessDay` is refused with 409 `HYBRID_SYNC_PENDING` while any hybrid till of the branch has unsent transactions, held commands, unverified references, or no BALANCED reconciliation for that date (`hybridClosingBlockers`). Branches without a hybrid till are unaffected. |
| Authorised reopening      | cloud | unchanged: existing reopen permissions and reasons.                                                                                                                                                                                                                                   |

## Closed periods and late sales

The database already refuses journal entries in a closed month (`PERIOD_CLOSED`, migration 0043)
and changes to a closed day's invoices (`BUSINESS_DATE_CLOSED`, migrations 0003/0042). When a
replayed till command hits either, ingestion holds it as `CLOSED_PERIOD` (its followers as
`BLOCKED`), the batch carries on, and the day stays blocked from closing. Finance either reopens
the period (existing workflow, with reason) and retries the conflict, or dismisses it and books a
correction in an open period. Nothing is posted into a locked period silently.

Tested: "a month closed in the cloud while the till traded offline" — sales held, closing blocked
(`COMMANDS_HELD_FOR_REVIEW`), month reopened, one retry released the held sale and its followers,
day balanced.

Calculations are the same on both sides because both run the same rules and the same
`summariseBranchDay`.
