# Financial reconciliation

## What is compared

`summariseBranchDay(state, branchId, businessDate)` (`src/hybrid/reconciliation.ts`) produces, in
minor units: counts and ids of orders (and cancelled orders), invoices (and paid invoices),
payments, receipts, refunds, stock movements, cash movements, rider custody movements and
journals; money totals `orderTotal`, `grossSales`, `discounts`, `tax`, `serviceCharge`,
`deliveryCharge`, `netSales`, `invoiceTotal`, `invoicePaid`, `outstanding`, `payments`,
`refunds`, `cashMovementsNet`, `riderCollections`, `riderRemittances`, `journalDebits`,
`journalCredits`, and payments by method (cash, M-Pesa, card, any configured method); and
integrity checks (overpaid invoices, unbalanced journals, payment references used twice). Cash movements are scoped to the
drawer sessions of that branch and date.

`compareDaySummaries(local, cloud, {pending, held, unverified})` returns:

| Result          | Meaning                                                                                               |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| `BALANCED`      | every id on both sides, every count and amount equal, nothing pending, held or unverified             |
| `INCOMPLETE`    | figures may match, but something is still waiting (upload, review or verification)                    |
| `DISCREPANCIES` | `MISSING_IN_CLOUD`, `MISSING_ON_TILL`, `COUNT_MISMATCH`, `AMOUNT_MISMATCH`, `INTEGRITY` items, listed |

## Flow

```mermaid
sequenceDiagram
  participant T as Till
  participant C as Cloud
  T->>T: summarise its day (SQLite state)
  T->>C: POST reconciliation {summary, pending, held, unverified}
  C->>C: summarise the cloud's day, compare, store hybrid_reconciliation_runs
  C-->>T: status + discrepancies
  T->>T: store local_reconciliation_runs
```

Started by the till (API `POST /reconciliation` on the local runtime, or `UploadClient.reconcile`)
— on demand, not on a schedule.

## Corrections

Reconciliation never edits records. Missing cloud sales are resolved by retrying held commands;
money that must not stand is corrected with the existing finance workflows (refunds, compensating
journals, cash movements with reasons), each audited. A dismissed command leaves its till-side
money as a discrepancy on purpose (tested: "holds … for review and accepts the rest").

## Results in tests

Balanced to the shilling for every business date in: the 40-order session (136 commands with
holds, cancellations, served marks, cash refund), the lost-acknowledgement drill, the closed-month
drill after reopening, and each of three days of the 72-hour outage. Not balanced, as designed,
after a dismissed forged command.

Rider collections and remittances are summed, but no Phase 4 test exercised a rider settlement;
credit sales and marketplace payouts appear only as invoices and payments (limitation L-8).
