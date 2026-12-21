# Offline restaurant operations across devices

Phase 5 adds no new business rule. Every device's commands run on the hub through the Phase 3
policy (`src/local-runtime/local-command-policy.ts`) and the shared transaction engine, so the list
of what works without internet is unchanged and now applies to every device in the branch:

| Operation                                        | Commands (examples)                                                                                          | Offline                                                                                                         |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Orders, held orders, modifications               | createOrder, holdOrder, releaseHeldOrder, upsertAndSendKitchen, amendKitchenOrder                            | yes                                                                                                             |
| Kitchen and bar production, dispatch             | setProductionStationStatus, recallProductionStation, markOrderServed, assignDeliveryRider, setDeliveryStatus | yes                                                                                                             |
| Bills, receipts and invoices                     | requestBillWithDraft, splitBill, mergeBills, print/receipt (marked "not yet tax-validated")                  | yes                                                                                                             |
| Cash payments                                    | settleInvoice / applyConfiguredPayment with a cash-category method only                                      | yes                                                                                                             |
| Shift management                                 | openPaymentDrawer, recordDrawerCashMovement, closeCashierShift                                               | yes (sensitive steps need access confirmed online within 12 h)                                                  |
| Inventory movements                              | recordWastage, recordBreakage (+ approvals); stock consumption by sales                                      | yes                                                                                                             |
| Local operational reporting                      | `GET transactions`, `inventory/availability`, `kitchen/tickets`, `sync/status`, day reconciliation input     | yes, from the hub's data                                                                                        |
| M-Pesa, card, bank confirmation                  | —                                                                                                            | **no**: recorded only as an unverified reference; the bill stays unpaid until the provider confirms (Phase 3/4) |
| Marketplace orders (Uber Eats, Glovo, Bolt Food) | —                                                                                                            | **no**: they need the provider and the cloud                                                                    |
| eTIMS and other statutory submissions            | —                                                                                                            | **no**: documents are marked NOT_SUBMITTED and are submitted after upload (not implemented yet, L-17)           |
| Day and period closing                           | —                                                                                                            | cloud only, and refused while any hybrid till has unsent or held work (Phase 4 `hybridClosingBlockers`)         |

Nothing reports an external transaction as successful when it is not.
