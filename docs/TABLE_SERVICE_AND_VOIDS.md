# Table service, scan to order and voids

## Customer QR ordering

A table QR opens the public menu with a compact menu-and-cart layout. Customers see **Dine in** and **Takeaway**, their scanned table number, item quantities/modifiers/notes and one **Order** action. Both choices retain the table reference and use in-restaurant menu prices. Table QR sessions cannot select delivery, kiosk or web channels, vouchers, tips or scheduled orders. Menu-only and revoked QR capabilities cannot submit orders. Switching scanned tables validates a new capability rather than reusing another table's guest session/cart.

Order submission creates a held request with mandatory cashier review, even if the restaurant normally accepts online orders automatically. The customer sees **Waiting for cashier acceptance**; payment is blocked while review is pending. Tracking reflects the reviewed items, total and subsequent preparation or rejection.

## Cashier review

On an enrolled sales terminal, staff with `guest_order.accept` see an automatic popup with the table number, order type, reference and requested items. The queue is visible throughout the staff workspace and refreshes through realtime events and a five-second poll while the page is open. Dismissing a popup leaves the order in the review queue. Existing roles must have this permission assigned; this change does not overwrite restaurant role permissions.

The cashier can adjust quantities, notes and modifiers, reject individual lines, add available menu items, replace the entire order, or reject the entire request with a reason. Items remaining in the review are accepted as one batch. **Review final total** checks current server prices, taxes and availability. **Accept & send kitchen** then updates the order and unpaid invoice together and creates durable kitchen work for the accepted batch. Rejection voids the unpaid invoice and creates no kitchen work. Already-entered POS cart contents remain separate.

The endpoint checks restaurant/branch/terminal permissions and stale order/price hashes. Atomic quote claims, browser-persisted retry keys, commit-time pricing/QR capability checks and revision checks prevent two cashiers or network retries from dispatching the same request twice. Ordinary POS editing, billing, payment and kitchen actions cannot bypass pending cashier review. Pending requests are excluded from KDS tickets. Existing non-QR waiter-review orders retain their waiter release flow. Applying a reservation deposit also waits for acceptance. Staff may still reject an already-submitted request after its original QR has been rotated.

## Timers and voids

- **Tables, Seating, POS floor view and Orders** show elapsed times from saved session, booking-lock or order timestamps. Timers survive refreshes. A red **Late order** indicator appears when an unfinished order reaches 20 minutes from its oldest outstanding kitchen dispatch (or creation while awaiting dispatch). Scheduled orders use their expected ready time. These are visual alerts on the open staff screen.
- **Tables → Scan to order · Table QR codes** opens QR management. Select a table, choose Ordering enabled, then generate and download/print its code. Rotating a code revokes its predecessor. The branch needs its guest page switched on (set up in the Guest page panel on the same screen, with `digital_menu.manage`) and an active order channel of type QR (Settings, POS and restaurant); the screen says which one is missing before a code is issued.
- **Orders → Void order / items** and **Invoices → Void selected invoice / items** require `orders.cancel` permission and a reason. Select full item lines or the whole unpaid record. Voids update orders, invoices, kitchen cancellation amendments and audit history atomically. Partial voids use the recorded transaction currency and retain tax/discount proportions and delivery charges. Invoice-specific voids with sibling invoices require the invoice correction workflow. Consumed inventory remains recorded. Pending guest requests use cashier review instead.
- Received or pending payments, closed periods, provider orders and split/merged invoices require the appropriate payment/refund/correction flow. Paid sales use refunds. Voided invoices remain in history and are excluded from outstanding totals and settlement controls.

No database migration or production configuration write is included. Local regression tests cover the backend rules; `npm run test:e2e -- tests/e2e/guest-order-review.spec.ts` uses disposable loopback fixtures for the customer-to-cashier flow. `SERAMET_E2E_CHROMIUM_PATH` can select an installed Chromium executable for that test.
