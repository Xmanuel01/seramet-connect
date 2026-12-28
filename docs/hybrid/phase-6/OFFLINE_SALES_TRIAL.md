# Offline sales: trial at one branch

A manager can move an approved branch's sales to its connected Windows PC, and back, from
**Download Windows app** in the navigation. Everything else stays as it was: no approved branch,
no change anywhere.

## Approving a branch (owner)

Set the Worker variable `HYBRID_OFFLINE_SALES_BRANCHES` to `tenantId:branchId`, comma separated
for several. It is the only way in: the manager's switch refuses any other branch, and it lets the
cloud accept offline sales from those branches only (`HYBRID_INGEST_ENABLED` stays unset). It is
not a secret. **Turn offline sales off before removing a branch from the list**, or the cloud
stops accepting what the PC still has to send.

## What the switch does

`src/server/offline-sales-api.ts`, `GET/POST /api/seramet/branches/offline-sales`. Needs a full
sign-in, `device.activate` and one assigned branch on screen.

- **On:** exactly one connected PC, seen in the last 7 minutes. The branch moves to the PILOT stage
  through the normal gates (audited), gets `cloud-ingest` and `offline-sales` for itself alone, and
  its PC is granted the branch's sales. The branch keeps selling online until that PC confirms. If
  it does not within 10 minutes, nothing has changed.
- **Off:** the PC sends everything, then the branch sells online again.
- **The PC is broken or lost:** the branch sells online at once. Sales the PC sends later are held
  for a manager's review, never added by themselves.

A production PC still refuses to give itself a branch (`LOCAL_AUTHORITY_NOT_CERTIFIED`); only the
cloud's grant works.

## Limits while it is on

- Cash only without internet. M-Pesa and card always need it.
- Daily close, period close, suppliers, payroll, marketplace and guest orders need the branch back
  online: turn it off first.
- The PC prints tickets, bills and receipts as plain text: no logo, and no M-Pesa QR on bills.
- After a restart without internet, only the last person who signed in on the PC can open the POS,
  with their PIN (KI-P6-OFFLINE-START-ONE-PERSON).

## Tested

- `scripts/test-offline-sales-browser.ts` ("offline-sales" check): a real Chromium, the built app
  with production page headers, and the built branch service as its own process. Connect, turn on,
  PIN, open drawer, order, bill and cash online; the same with the internet cut; kill the browser
  and the service, start both without internet, sell again; reconnect; turn off. The cloud holds
  each order once and the exact money, and the paper holds one ticket, bill and receipt a sale (the
  test replaces only Windows' print command). The API runs in development mode on SQLite there.
- `src/local-runtime/offline-sales.integration.test.ts`: the same journey with a production PC
  configuration, on SQLite and on the compiled PostgreSQL schema, plus every refusal, the forced
  stop, receipts, payments and balanced journals.

- `scripts/smoke-windows-printer.mjs` (Windows installer check): the same print code through a real
  Windows printer queue, as the service's own account; the queue writes to a file, not a USB port.

Not tested: a physical Windows PC, a real printer, the browser's own question about reaching the
app on this computer, a real power cut, and 24 or 72 hours without internet.

## Trial on the PC (test restaurant)

1. Print a test page from Windows, then from Seramet's Printers page. Install the app version shown
   in the dialog. Connect the PC if it isn't connected.
2. Turn on offline sales. Enter the PIN. Open the drawer.
3. Make 3 cash sales with internet. Unplug the internet. Make 5 more, printing each receipt.
4. Pull the PC's power. Start it, still without internet. Open Seramet, enter the PIN, make 2 more.
5. Plug the internet back. Wait 2 minutes, then turn off offline sales.
6. Compare: 10 sales, the cash total, the receipts and the stock used, in Receipts online.

Pass only if every sale and shilling matches and nothing waits for review. Record the result under
KI-406-OFFLINE-SALES-NOT-ACTIVE before any other branch is approved.
