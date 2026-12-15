# Known issues and evidence

| ID                         | Status                                                                                                      | Description                                                                                                                                                               | Evidence / next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KI-001                     | Candidate validated, not deployed                                                                           | Historical CI dependency audit, inventory fixture and interrupted menu-import browser failures.                                                                           | [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); candidate-specific six checks passed on c72947e. Main-based docs PR #291 head 735690b5 failed dependency audit on 13 Dec ([CI run](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208)); cross-spawn critical/high and minimatch moderate findings, downstream checks skipped. Resolve using the separately approved stabilisation candidate, then validate exact release SHA. Do not claim production resolution. |
| KI-002                     | Baseline identity verified; UI acceptance pending                                                           | Production at 88223c7a contains #280 unchanged in src/routes/marketplace.tsx. This does not include the new HC corrections.                                               | [#280](https://github.com/Xmanuel01/seramet-connect/pull/280), [release gate](PRODUCTION_READINESS.md), [Worker evidence](PRP_CLOUDFLARE_EVIDENCE.md).                                                                                                                                                                                                                                                                                                                                                                                                                |
| KI-003                     | Reported; needs reproduction                                                                                | Owner reported marketplace integration/order-entry complexity and prior missing Uber Eats orders/connection.                                                              | Reproduce against authorized branch and redacted diagnostics; separate UI discoverability from webhook/connection failures; do not replay live orders.                                                                                                                                                                                                                                                                                                                                                                                                                |
| KI-330-RECEIPT-LOGO-RASTER | Fixed in branch `claude/nifty-albattani-f0v4ej`; not released, physical acceptance pending                  | Image-mode (raster) printers printed bills, receipts and invoices without the saved receipt logo since typeset v3 printing (96f1188). Text-mode printers were unaffected. | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-330-SLIP-DETAILS        | Implemented in branch `claude/nifty-albattani-f0v4ej`; not released, owner review of printed output pending | Owner reported bills, invoices and receipts print too short and sparse.                                                                                                   | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| KI-330-PRINTERS-PAGE-CRASH | Fixed in branch `claude/nifty-albattani-f0v4ej`; not released                                               | Printers page showed "This page didn't load" in production when two printers claim the same station.                                                                      | [#330](https://github.com/Xmanuel01/seramet-connect/issues/330); see section below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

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

### KI-330-PRINTERS-PAGE-CRASH, 2026-12-15, high, fixed in branch / not released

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
- **Open:** the printer save API (`src/server/printing-api.ts`, POST
  `/api/seramet/printing/printers`) accepts a second printer claiming a station
  another enabled printer already prints, which is how this state arises.
  Rejecting or warning at save time needs an owner decision (a deliberate
  shared station vs. fallback printers). Until merged and deployed, the owner
  must remove BAR from one of the two printers; that is a configuration change
  only the owner can make.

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
