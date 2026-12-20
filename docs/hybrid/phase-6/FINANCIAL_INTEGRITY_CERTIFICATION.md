# Financial integrity certification report

Every item below is backed by an automated drill on this branch, run in the container on
20 Dec 2026, unless marked otherwise. Financial integrity failures block activation in code.

| Requirement (directive §6)                          | How it is guaranteed                                                                                                   | Evidence                                                                         | Result       |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------ |
| Local and cloud balances reconcile                  | Day reconciliation compares local and cloud summaries per business day                                                 | offline sessions, 72 h outage, Phase 6 workflow drill: BALANCED, 0 discrepancies | pass         |
| No duplicated transactions                          | Idempotency keys per command, ingestion ledger, re-upload returns DUPLICATE                                            | "uploading everything again changes nothing"; lost-ack + restart drill           | pass         |
| No completed transaction lost                       | Outbox in the same SQLite transaction as the sale; WAL; upload until confirmed; uninstall refused while sales are held | SIGKILL drill; restored outdated backup recovers lost sales                      | pass (Linux) |
| Inventory quantities reconcile                      | Stock movements compared in parity checks; recipe consumption posted on both sides identically                         | parity "same ids, same money" includes stock movements                           | pass         |
| Cashier balances match recorded payments            | Drawer expected cash from recorded payments; supervisor close counts against it                                        | Phase 6 shift-close drill; full-day cloud tests                                  | pass         |
| Refunds and voids accounted for                     | Refund request/approve/pay-out and cancel replayed by the cloud with fingerprints                                      | offline session with cash refund and cancellations                               | pass         |
| Synchronisation preserves audit trails              | Each side appends its own audit; the cloud keeps the commit audit of replayed commands                                 | ingestion tests                                                                  | pass         |
| Financial periods and closing controls              | A command for a closed business day is held, not posted; accepted only after finance reopens                           | "month closed in the cloud while the till traded offline" drill                  | pass         |
| Historical financial records unchanged by migration | Read-only migration client; history hash before/after equal; commit and movement counts unchanged                      | Phase 6 migration test                                                           | pass         |
| Migration money equal                               | Working-set money totals per record type and field equal; any difference blocks authority                              | Phase 6 tamper test (KES 100.00 detected)                                        | pass         |
| Divergent replay                                    | Business fingerprints compared per command; mismatch held for review, dependants blocked                               | "holds results that differ from the cloud's own replay"                          | pass         |

## Not certified

- Real M-Pesa confirmations (Daraja) and card payments: offline M-Pesa references are verified
  against provider evidence that the test inserts; card tenders are refused offline.
- eTIMS (KRA) fiscal receipts: not tested in any mode here.
- Marketplace orders (Uber Eats, Glovo, Bolt Food): no live connection.
- Rider cash settlement on the hub (R-7).
- Postgres: all drills ran on the SQLite adapter; the Postgres path of ingestion and verification
  has not been run (TD-P6-STAGING).

## Verdict

Financial integrity is certified for cash trading on a single branch hub at code level. It is not
certified for M-Pesa settlement, cards, eTIMS, marketplaces or rider settlement, nor on Postgres.
