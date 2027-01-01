# Offline operations

Source of truth: `src/local-runtime/local-command-policy.ts` (tested in
`local-runtime.unit.test.ts`). A command not listed there is refused on the till with
`422 NOT_ELIGIBLE_OFFLINE` and stays a cloud operation.

## What the till can do under local authority

| Workflow             | Commands                                                                                                                                                                                   | Extra conditions                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Orders               | `createOrder`, `holdOrder`, `releaseHeldOrder` (restore), `upsertOrderDraft`, `updateOrderDraft` (modify), `upsertAndSendKitchen`, `sendToKitchen`, `amendKitchenOrder`, `markOrderServed` | Dine-in, takeaway and own delivery share these                                                                                         |
| Cancellation         | `cancelOrder`, `voidOrder`                                                                                                                                                                 | Sensitive: the person's access confirmed online within 12 h                                                                            |
| Kitchen and bar      | `setProductionStationStatus`, `recallProductionStation`, kitchen print obligation claim, settle, review, reprint                                                                           | Review is a manager permission                                                                                                         |
| Bills                | `requestBillWithDraft`, `prepareInvoiceForPayment`, `createOpenBill`, `markBillPending`, `splitBill`, `mergeBills`, `recordReceiptReprint`                                                 | -                                                                                                                                      |
| Payments             | `settleInvoice`, `applyConfiguredPayment`                                                                                                                                                  | **Cash-category methods only**                                                                                                         |
| Extra money and tips | `settleOverpayment`, `decideOverpayment`, `finishOverpaymentRefund`, `keepOverpaymentAsCredit`, `payOutTips`, `undoTipPayout`                                                              | Access confirmed online within 12 hours. Also on records the cloud created, as only the hub writes to its branch                       |
| Cash drawer          | `openPaymentDrawer`; `recordDrawerCashMovement`, `closeCashierShift`                                                                                                                       | Movements and shift close are sensitive                                                                                                |
| Refunds              | `requestRefund`; `approveRefund`, `rejectRefund`, `payOutRefund`                                                                                                                           | Cash refunds only; approval and pay-out are sensitive                                                                                  |
| Own delivery         | `assignDeliveryRider`, `setDeliveryStatus` (dispatch, complete), `recordRiderCollection`                                                                                                   | Rider collection in cash only                                                                                                          |
| Inventory            | `recordWastage`, `recordBreakage`; `approveWastage`, `approveBreakage`                                                                                                                     | Approvals are sensitive. Recipe consumption is posted by the sale commit itself (state stock and the inventory ledger), once per order |

Every command must also pass the same permission and branch checks as in the cloud, and may only
change records this installation created (single-writer rule, `409 RECORD_OWNED_BY_CLOUD`
otherwise).

## Payments offline

- **Cash** settles normally, including change, through the shared engine.
- **M-Pesa, card, bank, wallet**: never marked successful offline and never simulated. The
  cashier can record the reference the customer shows (`POST /local/v1/payments/references`). It
  is stored as `MANUALLY_RECORDED_UNVERIFIED`, unique per (payment method, normalised
  reference), limited to what the invoice still owes including other pending references, and
  the bill stays unpaid. Only the provider or the approved reconciliation workflow, online, can
  verify it (Phase 4 uploads it). The engine's settle commands refuse non-cash methods offline
  with `409 EXTERNAL_PAYMENT_UNAVAILABLE_OFFLINE` (tested).
- **Split payment**: bills can be split offline (`splitBill`) and each part settled in cash.
  A mixed cash/M-Pesa settlement waits for the M-Pesa part to be verified online.

## Documents and fiscal status

Orders, bills and receipts issued offline are recorded in `local_documents` with
`fiscal_status = NOT_SUBMITTED`. No eTIMS invoice number, signature or QR code is fabricated;
printed receipts state that tax validation is pending. Fiscal submission is a cloud step after
upload (Phase 4).

## Not available offline in Phase 3

Business day close and financial period close (they need every transaction of the branch,
including cloud-only ones), procurement (purchase orders, receipts, supplier invoices),
production batches and prep records outside the sale commit, payroll and attendance,
marketplace and guest (QR) orders, M-Pesa STK push and card terminals, refunds to non-cash
tenders, reconciliation, configuration changes (menu, prices, staff, printers are changed in the
cloud and arrive by sync), reporting beyond the branch working state.

## Single-authority rules (until Phase 4)

- An installation writes only while it holds LOCAL_AUTHORITY ([authority](TRANSACTION_AUTHORITY.md)).
- It changes only records it created. An order the cloud created before the outage stays the
  cloud's; the till refuses to settle or change it rather than create a conflicting version.
- A command whose cloud outcome is uncertain is never re-created locally; it is retried against
  the cloud with the same key ([routing](FRONTEND_ROUTING.md)).

## Inventory behaviour offline

- Availability (`GET /local/v1/inventory/availability`) and recipe consumption use the shared
  engine, so the same stock rules apply as in the cloud. Consumption is posted once per order
  (the engine marks the order) and also written to the relational inventory ledger
  (`inventory_movements`) in the same commit; verified in the business-day test (44 movements,
  stock reduced by exactly the recipe quantities).
- Stock never goes below zero in the engine (it floors at zero, as in the cloud). A configurable
  negative-stock policy does not exist in today's engine and was not added (TD-370-NEGATIVE-STOCK).
- Stock receipts, transfers, counts, production batches and purchase orders stay cloud-only, so
  the till never competes with another branch or the warehouse for the same stock.
- Known defect found while testing, **pre-existing in the cloud too**: an order whose recipes
  produce two stock movements (two lines consuming stock) cannot be settled, because a unique
  index allows one stock movement per order reference (KI-370-STOCK-REFERENCE). Production has
  no recipes in this path today (read-only check, 2026-12-19), so no live sale is affected.
