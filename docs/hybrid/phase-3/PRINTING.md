# Local printing

`src/local-runtime/print-service.ts`, reusing `local-print-bridge` (`bridge-modules.ts`).

## Flow

1. Every order commit already writes kitchen print obligations atomically with the order
   (shared engine). Committing a sale does not depend on a printer.
2. The print worker (woken after each commit, plus a slow retry timer) claims pending obligations
   for this branch that this installation owns, through the shared obligation lifecycle
   (`claimKitchenPrintObligations`, as a normal local command, so the claim is itself an
   audited, idempotent commit).
3. Tickets are rendered with the shared KOT/BOT templates (`renderProductionTicket`) and receipts
   with `renderSalesReceipt`, then encoded to ESC/POS (`encodeEscPos`) and sent with the
   bridge's transports: raw TCP port 9100 (LAN and Wi-Fi printers) and the Windows spooler
   (`sendWindowsRaw`, USB and shared printers). Printer configuration comes from the cloud's
   hardware devices and print routes (downloaded at bootstrap).
4. Each job is one row in `local_print_jobs` with a unique de-duplication key (obligation or
   receipt id), so the same ticket is never queued twice (tested).

## Outcomes

| Transport outcome                                                                      | Job status                                                    | Obligation         | Retry                                                       |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------ | ----------------------------------------------------------- |
| Bytes written and confirmed                                                            | SENT                                                          | settled as printed | -                                                           |
| Not sent and known safe to retry (connection refused, printer offline before any byte) | PENDING → retried with backoff, up to 5 attempts, then FAILED | open               | automatic                                                   |
| May have printed (timeout after write, unconfirmed)                                    | **UNCERTAIN**                                                 | settled UNCERTAIN  | **never automatic**: a manager reviews (`POST print/retry`) |
| No printer configured for the station                                                  | FAILED                                                        | -                  | after configuration                                         |

UNCERTAIN exists so that a printer fault can never produce a duplicate ticket silently. Receipt
reprints need a reason and print "REPRINT". Offline receipts carry "Recorded on the local till.
Tax validation pending." Jobs left PRINTING by a crash are marked UNCERTAIN at the next start-up
and recorded in `local_recovery_log`.

## Formats

KOT and BOT formats are the existing Seramet templates, unchanged. The bridge's raster logo
printing is not wired into the runtime yet (text ESC/POS only).

## Verified

Through the local API with a stub transport (`local-runtime-api.integration.test.ts`): KOT and BOT
per station, no duplicate after re-queueing, printer failure handling, UNCERTAIN review and
receipt reprint rules. Physical printers were **not** exercised in Phase 3.
