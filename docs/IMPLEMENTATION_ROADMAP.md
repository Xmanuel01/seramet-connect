# Engineering implementation roadmap

This is a proposed work queue, not blanket implementation or release approval.

1. Production release readiness: follow #289; verify exact live SHA/schema/rollback and identify marketplace candidate without bundling unrelated changes. Keep #290 separate until authorized.
2. Marketplace hardcoding: HC-001 first, then HC-002–005; evaluate HC-006–011 before changing invariants. Use existing settings/config parser; no unrelated redesign.
3. System-wide audit: inventory source paths, trace UI → service/API → persistence → external provider, identify hardcoded business policy, fake/placeholder behavior, dead controls, incomplete workflows and duplicated authority. Record verified findings with exact evidence; distinguish legitimate constants and fixtures.
4. Remediation batches: prioritize P0 security/data integrity and P1 core operations, then UX and technical maintenance. Require per-module tests, permissions and tenant isolation checks.
5. Receipt branding follow-ups ([#330](https://github.com/Xmanuel01/seramet-connect/issues/330)): per-document logo toggles (HC-330-SHOW-LOGO), original-asset storage and digital-receipt logo (TD-330-LOGO-ASSET), size/brightness controls and a 58/80mm preview inside the logo panel. Deferred; not started.
6. Release: link PRs, exact SHA CI, approval, health and rollback. Update registers only on evidence.

## Coverage matrix (initial, not exhaustive)

Sampled source baseline: `88223c7a549339a43bdb9efb39f16d35da77596b`. Initial samples were targeted scans for fixed values and UI defaults, not full module audits. Evidence:

| Module                             | Current coverage                                                                                                                                                                 | Next inspection                                          |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Marketplace / integrations         | src/routes/marketplace.tsx, src/components/app/MarketplaceConnections.tsx, src/routes/integrations.tsx, src/integrations/marketplace/types.ts and operations-view.ts; HC-001–011 | Provider adapters, webhook, outbox, settings, settlement |
| POS                                | src/routes/pos.tsx; guest-count display parsing TD-006                                                                                                                           | Order lifecycle, price/tax, discount, offline/print      |
| Inventory / procurement            | src/routes/inventory.tsx; no new verified defect recorded                                                                                                                        | Units, valuation, stock rules, suppliers, purchasing     |
| Delivery / riders                  | src/routes/delivery.tsx and src/routes/riders.tsx; no new verified defect recorded                                                                                               | Fees, custody, dispatch, settlements                     |
| Finance                            | src/routes/period-close.tsx; no new verified defect recorded                                                                                                                     | Journals, tax, currency, reconciliation, closing         |
| CRM                                | src/routes/crm.tsx; no new verified defect recorded                                                                                                                              | Customer identity, credits, loyalty                      |
| Settings / access                  | src/routes/settings.tsx; no new verified defect recorded                                                                                                                         | Role enforcement, preferences, configuration persistence |
| HR / payroll                       | Not audited                                                                                                                                                                      | Discover actual module paths and capabilities            |
| Reporting / dashboard              | Not audited                                                                                                                                                                      | Discover actual paths, filters, data authority           |
| Guest, reservations, KDS, printing | Not audited                                                                                                                                                                      | Workflow, device access, reliability                     |
| Security / infrastructure          | Existing docs and schema marker only                                                                                                                                             | Auth, secrets, isolation, queue, backup, deployment      |

Workflow: Backlog → Approved → In progress → Review → Validated → Deployed. GitHub issues track execution; documents retain durable evidence. Create a scoped issue/PR for approved batches rather than one sweeping refactor.

2026-12-13: #290, #291 and the dedicated HC-001 through HC-011 corrections are
authorized for protected integration, not exemption from exact-candidate approval.
Use the [readiness matrix](PRP_PILOT_MATRIX.md) for evidence, blockers and pilot sign-off.

2026-12-15, Uber Eats ([#335](https://github.com/Xmanuel01/seramet-connect/issues/335)): deferred work after the code-only fixes —
(a) merchant provisioning: `authorization_code` + `eats.pos_provisioning`, store discovery, `POST /v1/eats/stores/{id}/pos_data`, persisted store binding replacing manual `externalStoreId`;
(b) Reporting API reconciliation with `eats.report` (client credentials) so payouts, refunds and chargebacks settle against Uber reports, not order totals;
(c) create MODIFIER_GROUP/MODIFIER mappings after a confirmed publish and show per-group changes in the menu preview;
(d) stable category ids from catalogue ids instead of name slugs;
(e) token cache shared across Worker isolates. Each needs its own scoped PR and Uber sandbox evidence.

## Resource budget follow-ups (#312, 2026-12-14)

Deferred from the Hyperdrive query budget work ([RESOURCE_USAGE.md](RESOURCE_USAGE.md)):
gate hourly recalculations on change events where the owner approves
(TD-312-hourly-recalculations); decide summary sends inside the sweep (TD-312-summary-dispatch);
slow or retire the SSE fallback (TD-312-sse-fallback); verify savings after deploy
(PRR-312-hyperdrive-budget).

## Full-day certification follow-ups (#398, 2026-12-21)

- **ROADMAP-398-MULTI-BRANCH-DAY:** run `full-day-simulation.test.ts` for two branches of one business on the same date. Check that each close sees only its own branch and that the business-level report adds up.
- **ROADMAP-398-BROWSER-DAY:** drive a shortened day through the till, kitchen screen, Invoices and Period Close in the browser (Playwright) against a disposable database. The simulation covers server commands only.
- **ROADMAP-398-SERVER-PRICING:** server-side pricing and VAT (TD-011 update), then drop the client `financialOverride` from the simulation so it proves the server's own figures.
- **ROADMAP-398-NONCASH-REFUND:** owner-directed candidate [#432](https://github.com/Xmanuel01/seramet-connect/issues/432) adds a confirmed M-Pesa refund and close-day regression to `src/server/full-day-of-sales.test.ts`. Full 169-order simulation and production provider verification remain follow-ups.

## Till cash controls follow-ups (#401, 2026-12-22)

- **ROADMAP-401-HUB-PIN:** supervisor code-and-PIN approval on hub-routed tills (KI-401-HUB-SUPERVISOR-PIN).
- **ROADMAP-401-DROP-PROMPT:** optional branch maximum cash in a drawer. Above it the till prompts a safe drop. Not built: it needs an owner-set amount, which is business policy.
- **ROADMAP-401-CARRY-FORWARD:** the float is a fixed branch amount (imprest), as the owner chose. Carrying last night's closing cash forward as the next float is not built.
- **ROADMAP-401-PIN-E2E:** a browser journey for the PIN approval. It needs two signed-in staff in the e2e seed. The API path is covered by `src/server/cash-payout-approval-api.test.ts`.

## Hybrid programme — #356 (2026-12-18)

See [six-phase architecture and gated migration plan](hybrid/PHASE_1_FOUNDATION.md).
Phase 2 (owner directive 2026-12-19) is the cloud event and synchronisation foundation in
PR #366 ([Phase 2 docs](hybrid/phase-2/README.md)); the Windows companion and later phases move
one step later. Follow-ups: [Phase 3 requirements](hybrid/phase-2/PHASE_3_REQUIREMENTS.md),
TD-366-EVENT-COVERAGE, TD-366-SYNC-BUDGET.
Phase 3 (owner directive 2026-12-19, PR #370, [Phase 3 docs](hybrid/phase-3/README.md)): local
runtime, embedded SQLite and offline transaction engine reusing the cloud commit path; outbound
queue held. Next: [Phase 4 requirements](hybrid/phase-3/PHASE_4_REQUIREMENTS.md) (ingestion,
conflicts, cloud lease, reconciliation, POS wiring, Windows certification).
Phase 1 is isolated on `hybrid/01-foundation`; no on-device transaction authority or production
deployment is part of this change. Following phases are separate release candidates with
explicit compatibility, shadow parity, crash recovery and financial reconciliation gates.
Phase 4 (owner directive 2026-12-19, branch `feature/hybrid-phase-4-bidirectional-sync`,
[Phase 4 docs](hybrid/phase-4/README.md)): cloud-issued authority epochs with an in-commit writer
guard, ingestion that replays till commands through the same rules and compares business
fingerprints, conflict review, payment-reference verification, day reconciliation and closing
blockers. Next: [Phase 5 requirements](hybrid/phase-4/PHASE_5_REQUIREMENTS.md) (Windows
certification, POS wiring, manager screens, staging Postgres, eTIMS, installer).
Phase 5 (owner directive 2026-12-19 21:40Z, branch `feature/hybrid-phase-5-lan-installer`,
[Phase 5 docs](hybrid/phase-5/README.md)): one hub per branch serving tills, supervisor PCs,
kitchen and bar screens and dispatch over pinned TLS with pairing codes, device ceilings and
device-bound sessions; remote management commands through the device inbox (migration 0049);
readiness gate before authority; backup key escrow; Windows installer (NSIS, Node single
executable), signing and signed-update infrastructure; Windows CI smoke test. Follow-ups, in order:
signing certificate and update key (owner), Windows till drills, POS wiring, manager screens,
phone devices (TD-P5-PHONE-DEVICES), staging measurements
([Phase 6 readiness](hybrid/phase-5/PHASE_6_READINESS.md)).

## Hybrid Phase 6 follow-ups (2026-12-20)

In order: POS screens on the hub (KI-P6-HUB-NOT-ON-POS: code done 2026-12-20, real-browser and
till check open, KI-P6-POS-HUB-BROWSER; offline page done, offline start for any cashier KI-P6-OFFLINE-START-ONE-PERSON); hub credential screen
(TD-P6-CREDENTIAL-SCREEN); on-site Westlands till drill; Postgres staging run and cost
measurement (TD-P6-STAGING); rider drill (KI-P6-RIDER-ON-HUB); manager screens; alert delivery;
code signing when funded (KI-P5-INSTALLER-UNSIGNED); hub database encryption.

### ROADMAP-367 — Mobile application delivery and page certification

- Date: 2026-12-19. Owner: mobile experience workstream, [#367](https://github.com/Xmanuel01/seramet-connect/issues/367). Baseline: `ea2630b8bc9c4cf584fc305a75c8703d3c9196e7`.
- Status: implemented shared adaptive presentation and page-specific refinements on PR #368; browser/device acceptance remains open. The original semantic theme, permissions, desktop layout and hybrid boundaries are retained. See [mobile coverage](mobile-experience.md).
- Outstanding: rerun all-route browser audit after addressing four 320px findings in the first real CI run (KI-367-NARROW); real-phone install and invitation acceptance, signed Android APK and website distribution (no artifact exists yet). The iPhone install path is the existing web manifest and home-screen web app, not a native application. No offline capability or successful native installation is implied by this UI work.
- Acceptance: 320–430px viewport and tablet coverage, representative role tests, unchanged desktop/printing/financial behaviours, physical iOS and Android install and launch, invitation tokens consumed only by existing authorised flow, signed APK verified before publication. Do not alter the six-phase hybrid programme.

- Android follow-up: dedicated app shell, packaging and owner-controlled signing workflow prepared. Certified mobile parent `130ba8128fdcf4f181ce920a38bbb32102f9f61c` passed all 7 workflows; four narrow regressions passed the dedicated job (108/108 addresses). Configure protected signing identity and certify the exact APK before publishing; see [Android release runbook](android-release.md).

### ROADMAP-367-REDESIGN — Native-style phone UI (owner-approved design)

- Date: 2026-12-20. Owner: mobile experience workstream, [#367](https://github.com/Xmanuel01/seramet-connect/issues/367). Baseline: `7b9d3d1e`. Approved mockup (owner, 2026-12-20): Home, POS, Orders, More, Settings, employee PIN sign-in (phone passcode style) and owner sign-in, in the Seramet teal/deep-green theme; desktop and tablet unchanged.
- Step 1 (branch `feat/mobile-shell-signin`): v2 design approved by the owner 2026-12-20 (chat-app style). Floating pill tab bar Home, POS, Orders, Reports, More (permission-filtered, unchanged authority) with a sliding active pill; side panel replacing the phone drawer (page slides right and blurs; opens by menu button or left-edge swipe, closes by tap beside it, swipe left or Escape) listing main pages, Pinned and Recent pages and New order/Search/Settings; More is a bottom sheet of module cards with page search and per-page pins; Settings is a bottom sheet with working items only (profile, restaurant, Restaurant settings link, light/dark, reload, install, sign out). Sheets close by dragging the grab handle down. Pinned/recent pages are stored per tenant and user on the device only and resolved against the person's current navigation, so lost access removes them. Employee PIN screen: deep-green top with SERAMET, white sheet with field, people, dots and keypad. Reduced-motion turns slides into instant changes. New theme token `--brand-deep`. No server, permission or authentication behaviour changed.
- Deferred from the approved mockup (not shown in the app until built): Android back button/gesture closing the panel or top sheet before navigating; pinning a page to the tab bar itself; order details as a half-height sheet; settings for fingerprint/Face ID, change PIN, auto-lock, signed-in devices, text size, sounds and vibration, start page, keep screen on at POS, offline and sync status; record-level Recent items (e.g. a specific order) — Recent currently lists pages.
- Step 2 (open): phone layouts for Home dashboard cards, POS photo grid with floating order bar, Orders card list and grouped Settings. Acceptance: mobile-all-pages suite at 320/390/430px, representative cashier and owner flows on a real iPhone and Android phone.
- Step 3 (open), ROADMAP-367-BIOMETRIC: owner approved fingerprint/Face ID unlock after a first PIN sign-in on a device. Requires a server-verified WebAuthn platform-credential design bound to employee, tenant and device, revocation with PIN reset/device revoke, lockout parity with PIN, audit events and a security review before release. Not started; no biometric control is shown until it works.

## ROADMAP-404 — Direct merchant M-Pesa completion

[#404](https://github.com/Xmanuel01/seramet-connect/issues/404), 2026-12-24.
The candidate implements source-linked hybrid verification/allocation, received callback
replay, sandbox history registration and bounded page recovery, exact imported-bank-credit
settlement matching, and gated sandbox balances, reversal and maker/checker B2B/B2C
operations. No new migration; no live movement. Remaining release gates:

1. Verify cloud-to-till allocation and concurrent/closed-period scenarios on the exact
   candidate in the disposable PostgreSQL and local-runtime environments.
2. Confirm the actual merchant Pull Transactions transport/response contract and entitlement;
   add approved scheduling, durable checkpoints with overlap and gap recovery; validate real
   sandbox response and older merchant statement recovery.
3. Obtain official M-Pesa/NCBA settlement feed and account mappings. Certify gross, charges,
   net and batch/transfer identities, automated ingestion, reconciliation exceptions, and
   no duplicate journals. The current exact imported-credit matcher does not infer aggregates.
4. Certify permitted merchant-specific reversal and payout contracts, full and partial refund
   requirements, timeouts, callbacks, ledger postings and recovery. Booking a refund liability
   does not prove that money left; no induced retry after uncertain acknowledgement.
5. Verify actual Safaricom sandbox and live merchant credentials and entitlements; separately
   approve controlled live transactions and protected production release with exact candidate
   checks, verified backups and recovery.

## IR-EMPLOYEE-EXTRA-PERMISSIONS: Extra permissions for one employee

- 2026-12-29, owner request, P2, implemented in the implementing PR, not released. Owner: settings / access.
- Employees now has "Extra permissions" for each person. What they get is added to their role; the role's own permissions are shown and stay on.
- Storage: a role only that person holds (`src/platform/personal-access.ts`), beside their job role. Every access check already adds up all of a person's roles, so no check and no schema changed. These roles are left out of role lists, role assignment and role editing.
- Rules (`src/server/employee-extra-permissions.ts`): needs `users.manage` and `settings.role.manage` in a full sign-in; nobody gives or removes access they don't hold, changes their own or the owner's access, or acts outside their branches; ownership transfer and platform permissions are never given this way; each change is audited with a reason.
- Open: a till working offline applies a change at its next sync. Branch apps built before this PR may show "Extra permissions" as the person's role name; access is right.
- Evidence: `identity-device-branch-hardening.test.ts`, `employee-extra-permissions.spec.ts`. Acceptance: the owner gives one real employee an extra permission, and a colleague with the same role does not get it.

## IR-461-OVERPAYMENTS: Money a customer pays above the bill

- 2026-12-31, high, live since 12:49 EAT (PR #474, owner approved `cdf55595`, merged as `ad59bdb2`). Owner request: handle overpayments across Seramet, not only at the till. Source: finding `KI-461-MPESA-OVERPAY`.
- **How it works:** `src/payments/overpayments.ts`. The whole payment stays one payment transaction. The part above the bill becomes one `payments:overpayments` record, named after that transaction, holding every use of it. A use reserves its amount when it is asked for, so the same money cannot be used twice.
- **Uses:** cash from an open drawer, another bill of the branch, a tip the customer agreed to, or money sent back by M-Pesa, card or bank and confirmed with its code. It can also be kept under the customer's name and phone. Several uses can share one overpayment. Undecided money simply stays owed.
- **Ledger:** the collection credits the extra to `2400 Customer overpayments and credits` (liability), never to sales or receivables. Tips move to `2500 Tips owed to staff` (liability). Cash returned is a drawer movement tied to the payment, so it is not an expense. Both accounts are created and mapped the first time they are needed, like `6200`; a business can map its own in Setup Centre (`CUSTOMER_OVERPAYMENTS`, `TIPS_PAYABLE`). No migration.
- **Choices and approval:** per branch, in Period Close, Branch closing settings. Cash and tips need "Approve till pay-outs", refunds need "Approve refunds"; the limit says up to what amount nobody is asked, and with no limit every one is. The person who asks cannot approve. No new permission.
- **Where it shows:** Payments, Overpayments (history, balances, approvals); the payment pop-up on Invoices; daily closing record, screen, email and PDF; End of day; M-Pesa totals; statements through the ledger; `buildCustomerStatement` (`creditHeldMinor`); audit events.
- **Offline:** tills take only cash while offline (existing rule), so extra money can only be recorded online. A branch hub shows it, but refuses to use it without a connection and then sends the decision to the cloud once, so an offline till cannot spend it a second time. Covered in `local-runtime-bidirectional.integration.test.ts`.
- **Evidence:** "money paid above the bill" in `src/server/full-day-of-sales.test.ts` (real commands, database and ledger; drawer, closing, End of day, profit and loss, balance sheet, cash movement and trial balance agree) and `tests/e2e/simpler-pages.spec.ts`.
- **Undoing a tip pay-out (`IR-461-OVERPAYMENTS-TIP-PAYOUT-UNDO`):** 2027-01-01, live since 07:32 EAT (PR #480, owner approved `26903bb3`, merged as `f30d9b1b`). Whoever may approve till pay-outs takes a pay-out back whole, with a reason. Cash goes into an open drawer on the day of the undo, the debt returns to `2500`, and the first entries stay (`undoTipPayout`, journal `TIP_PAYOUT_UNDONE`). Its payment code can be entered again. Evidence: "undoes a mistaken pay-out" in `src/server/full-day-of-sales.test.ts` and `tests/e2e/simpler-pages.spec.ts`.
- **Extra money on a branch hub (`IR-461-OVERPAYMENTS-HUB-CASH`):** 2027-01-01, same release. Reproduced at `616a3b72`: cash returned to a customer on a branch run by a hub was taken by the online system from its copy of the hub's drawer. If the till recorded any other cash before the next sync, or had some not yet sent, that entry was held as `BUSINESS_DIVERGENCE` and the two drawers stayed apart. No live branch runs a hub. Now the hub runs overpayment and tip commands itself, offline too, as only it writes to a branch it runs (`hubChangedEntities` in `src/local-runtime/local-command-policy.ts`). Using the money on a bill the online system made is still done online, and waits (`OVERPAYMENT_STILL_SYNCING`) until both sides have the last change. If a hub is replaced while it holds unsent work, the same money could be used on both sides; the hub's entry is then held for review, as with any sale. Evidence: "is used by the hub from its own drawer" in `src/local-runtime/local-runtime-bidirectional.integration.test.ts`.
- **Delivery-app orders (`IR-461-OVERPAYMENTS-APP-ORDER`):** 2027-01-01, live since 06:19 EAT (PR #476, owner approved `c1547f9a`, merged as `3b148135`). The app's own extra (what it asks above the order) stays sales. What a customer sends above the app's amount by M-Pesa, card or bank in Collect is recorded in full; the rest becomes the customer's credit, named by the app as set up and its order number, or stays undecided where the branch switched credit off. Cash above it is refused as change. Before this, Collect refused it. The day's money received and End of day count only the app's amount as the order's. Rider collections (`recordRiderCollection`) still refuse more than is due. Evidence: "on a delivery-app order" in `src/server/full-day-of-sales.test.ts` and `tests/e2e/simpler-pages.spec.ts`.
- **Tips paid to staff (`IR-461-OVERPAYMENTS-TIP-PAYOUT`):** 2026-12-31, live since 14:17 EAT (PR #475, owner approved `fc1eb641`, merged as `331ca225`). Payments, Overpayments, Staff tips: whoever may approve till pay-outs shares what is owed among active staff of the branch, in cash from an open drawer or already sent by M-Pesa or bank with its code. `src/payments/tip-payouts.ts`. It debits `2500` and credits cash or the method's collection account, so it is not an expense. What is owed is worked out from the tips and pay-outs, never typed. Daily closing, End of day, the closing email and the audit log show it. While a branch hub runs the branch, the hub pays tips from its own drawer, offline too, and the online system applies the same rules when it is sent. Evidence: "tips paid to staff" in `src/server/full-day-of-sales.test.ts`, `src/local-runtime/local-runtime-bidirectional.integration.test.ts` and `tests/e2e/simpler-pages.spec.ts`.
- **Open, not built:**
  - `IR-461-OVERPAYMENTS-AUTO-REFUND`: Seramet does not send M-Pesa refunds itself. No live business has M-Pesa connected. Next: use a provider payout once one is connected; status and code tracking already exist.
  - `IR-461-OVERPAYMENTS-REFUND-CREDIT-BILL`: a bill paid with customer credit cannot be refunded in Refunds, which looks for the original payment method. Next: refund back to the credit.
  - `IR-461-OVERPAYMENTS-BANK-MATCH`: money sent back is not matched to the bank statement automatically; its code is on the record.
  - `IR-461-OVERPAYMENTS-CROSS-BRANCH`: credit can be used only at the branch that took it.

## IR-462-SIMPLER-PAGES: Shorter pages, starting with the five busiest

- 2026-12-30, medium, groups A, B and C, Invoices, Receipts, Pending, Refunds, Online Orders and the other lists of records released. Owner request: find the disorganised and wordy pages, then simplify them. Mock-up approved by the owner on 2026-12-30.
- Measured on a disposable copy of `main` at `3fc7493e` (107 addresses, 390 px and 1280 px, little data): Printers had about 200 words of explanation; on a phone six buttons, seven totals and seven filters came before the first order; Delivery had six overlapping tabs.
- **Group A, live since 2026-12-30 16:24 EAT** (PR #462, owner approved `2b12ef70`, merged as `34478543`): Orders, Delivery, Marketplace, Printers, and Settings → Users and access. Shared parts in `src/components/app/page-parts.tsx` (tabs, quick views, totals strip, filter sheet, details sheet). No server, permission, total or ledger rule changed.
- Behaviour that moved: `/delivery` opens on active deliveries of any date, and its totals cover today or the chosen dates; "Assign next rider" is now a button on each delivery, those waiting for a rider first; a new app order can be accepted from the list with the store's default minutes; removing a role asks first; the page says when a filter out of sight narrows the list.
- **Group B, live since 2026-12-30 17:43 EAT** (PR #464, owner approved `775415cb`, merged as `8c9d6209`): Employees, Payroll and Team Timecards show one short row per person on a phone, and a tap opens the rest (`phoneRow` on `ResponsiveTable`, reusable for other tables). Imports and Image Manager show category names in words, hide the system's own item identifiers and drop empty photo boxes; the Imports search box is usable on a phone again. No server, permission, pay or attendance rule changed.
- Behaviour that moved in group B: on a phone, tapping an employee opens the row and "Edit" is inside it (on a computer the row still opens the form); Timecards keeps employee, status and verification behind "Filters", and the dates show for a custom period; the Employees "Branches" total and the Payroll "Employees" total are gone; Image Manager shows three totals instead of six.
- **Invoices and Receipts, live since 2026-12-30 18:41 EAT** (PR #465, owner approved `4f70bc0b`, merged as `6de5da7b`): both use the Orders layout through the shared `src/components/app/RecordList.tsx`, which Orders now uses too. No server, payment, permission or ledger rule changed. What moved: every action sits with the chosen invoice or receipt, and Settle also stays in the invoice row on wider screens; an invoice number opens its details instead of the split form; the date is behind "Filters"; merging starts from the ticked invoices, or "Pick to merge" on a phone; the Receipts "Digital delivery" total is gone. An unconfirmed app-order collection is now remembered by the page, so closing the invoice cannot make it collectable twice before a reload.
- **Pending, Refunds and Online Orders, live since 2026-12-30 20:01 EAT** (PR #467, owner approved `bf209aaa`, merged as `f5ac5f3d`; owner request, 2026-12-30: every page that mirrors Invoices or Orders): they use the same shared list. Refund actions sit with the chosen refund; approving still needs a second person, on the page and on the server. Checkboxes appear only where several records can be acted on at once.
- **The other lists of records, live since 2026-12-31 05:51 EAT** (PR #468, owner approved `a382bff1`, merged as `23f82208`): Purchase orders, Stock requests, Supplier bills, Transfers, Store issues, Vouchers, Gift cards, Feedback and Privacy requests use the same shared list; Receiving and Stock counts are forms, so on a phone each item folds to one row with its number box showing. No server, stock, ledger or permission rule changed. What moved: every action sits with the chosen record; receiving a transfer and issuing store items open in a pop-up; "Post receipt" is "Save delivery", "Dispatch" is "Send" and "Warehouse" reads "Store"; internal identifiers (receipt key, snapshot time, user ids on a transfer) are gone; "Anonymize" is "Remove their details" and now asks first, because it cannot be undone. Fixed on the way: Transfers cleared its own confirmation as soon as it showed, and could offer Receive with an out-of-date shipment.
- **Marketplace, Table QR codes and the table filters, live since 2027-01-01 21:11 EAT** (PR #505, owner approved `4d32fb69`, merged as `092461a6`). The owner approved the mock-ups for phone and computer on 2027-01-01 at 18:23 EAT and kept the rest of Front of House and the POS as they are.
  - Marketplace (`src/routes/marketplace.tsx`): Orders and Stores; a store opens with Orders, Menu and Settings, each with its own address. "Done" replaces History. The separate "Store menu" and "Menu" tabs are one list (`src/components/app/StoreMenu.tsx`).
  - Store menu: changes wait on the screen until "Send N changes" is pressed. The server now says what the app does not have yet (`storeMenuChanges`, returned as `changes` by the menu preview), leaving out what is already on its way. `storeMenuPlan` picks the lightest way to send: only stock, or the whole menu once. A price changed on the branch menu goes out with the whole menu, so it is no longer fixed per store by "Update prices". "Send the whole menu again" is there for what isn't on a dish, such as new opening hours. Taking a dish off an app asks first. See also KI-505-MENU-NOT-RESENT. Sending again after a lost answer keeps the same key.
  - Store settings (`src/components/app/StoreSettings.tsx`): the audit reason is written from what changed ("Cooking time (minutes): 17 to 22") instead of typed. Pausing uses the length on the screen. Closing asks first and says for how long, as it has always reopened after the pause length.
  - Table QR codes (`src/routes/qr-management.tsx`, `src/guest/GuestPageSheet.tsx`): one row a table, no history. Only the last four characters of a code are stored, so a code can be printed only right after it is made; the page says so. Codes in use are read first, so old ones can't push them past the 500-row limit. The printed card prints alone.
  - Front of House: only the table filters changed (All, Free, Occupied, Reserved, and the area when there is more than one).
  - Not tried against a real delivery app; the providers were stand-ins. Evidence: `src/integrations/marketplace/store-menu-changes.test.ts`, `policy-words.test.ts`, `operations-view.test.ts`, `tests/e2e/marketplace-policy.spec.ts`, `category-workflows.spec.ts`. Acceptance: the owner turns one dish off and on again in one store and sees it in the app, and prints one table code that opens the guest page.
- **Kitchen: Bar, Prep, Production, Recipes and Cookbook, released 2027-01-02** (PR #508, owner approved `98beb281` at 07:05 EAT, merged as `a7f314e9`, production build succeeded 07:07 EAT; not yet confirmed by the owner on the live pages). The owner approved the mock-ups for phone and computer on 2027-01-01 at 21:26 EAT. Portions, Stock Requests, Analytics and Kitchen Display are unchanged.
  - What moved: Bar drops the bar menu and the queued-prints count. Prep's Start approves and starts in one press for somebody who may do both; others still see Approve or "Waiting for approval". Its "Suggest again" is under the list. Production's Cancel shows only on planned runs. Cookbook recipes have their own page (`/cookbook?recipe=`), linked from Recipes and Prep, and print for the amount chosen (new).
  - Refresh buttons are gone: `src/hooks/use-quiet-refresh.ts` reads Prep and Production each minute while the page is in view, and all four pages on coming back to them. Recipes and Cookbook skip the clock because reading the recipe list takes several queries for each ingredient.
  - Evidence: `tests/e2e/category-workflows.spec.ts` (prep and production from start to finish, the cookbook's printed sheet, a bar order with stand-in data), `src/inventory/recipe-margin.test.ts`, `src/cookbook/scaling.test.ts`. Production has no recipes yet, so none of this was seen with live data. Acceptance: the owner adds one recipe, makes it in Prep, and sees the stock change.
- **Inventory: Overview, Items, Stock counts, Losses, Categories, Stores, Store issues and Transfers, candidate, not released** (PR #512). The owner saw the mock-ups for phone and computer on 2027-01-02 and asked that categories can be created and edited (07:16 EAT).
  - What moved: "By store" is a store filter on Items. Codes, SKU, bought-in unit, expiry and the lesser order levels sit under More. Recalculate is "Work out again" under Order levels. The category table's column picker and its export are gone; Items exports with the category. Reasons are picked instead of typed as codes; older codes still read as words. In a count with hidden amounts, the approver gives the reason. Approving a loss takes one press and records "Checked and approved"; rejecting still asks why.
  - New on the server: `POST /api/seramet/inventory/categories/:id`, `.../categories/:id/close` and `.../items/:id/category`, all behind `inventory.adjust` and audited. A category with items in any branch stays open.
  - Evidence: `tests/e2e/category-workflows.spec.ts` ("categories, stores and items...", "stock is corrected..."), `tests/e2e/store-issues.spec.ts`, `src/inventory/inventory-procurement-regression.test.ts`, `src/inventory/inventory-words.test.ts`. Production has one store and no stock items, so none of this was seen with live data. Acceptance: needs KI-512-STOCK-ACCOUNTS first, then the owner adds an item, corrects its stock, approves it and sees the amount change.
- **Declined by the owner, 2027-01-01:** asking whether the food was already served when an order is entered late (PR #498, closed unmerged). Do not bring it back.
- **Checked 2026-12-31, no action needed:** sending a transfer needs both branches linked to a legal company; otherwise the server refuses with "Transfer branches require authoritative legal-entity mappings". A read-only query showed every live branch is linked.
- **Group C, live since 2026-12-30 20:01 EAT** (same PR #467): Kitchen analytics opens with six numbers in plain words, and the rest sit behind "All numbers"; Loyalty has one Create button (program, member, reward, level) and fills in the short code from the name; Prep, Production, Employees, Invoices and the Windows app download use plain words. No server, stock, points or permission rule changed. What moved: "Regenerate" in Prep is "Suggest again" and "Complete" in Production is "Finish"; "Warehouse" reads "Store" in the Prep and Production forms; prep cards show only the labels that need attention; Production no longer shows the internal run number or the average yield difference (that average is in Kitchen analytics).
- Not looked at in the audit: every pop-up and Setup step was read in the source only. Pages with a lot of live data may be longer than measured.
- Evidence: `tests/e2e/simpler-pages.spec.ts`, and `tests/e2e/store-issues.spec.ts` for the stock, buying and customer lists. Acceptance: the owner uses the five pages on a phone and a till on the live system.

## ROADMAP-521-PRINT-AGENT: Print without a browser open

- 2027-01-02, P1 follow-up to [PR #521](https://github.com/Xmanuel01/seramet-connect/pull/521) (TD-521-BROWSER-ONLY, KI-521-KOT-UNPRINTED). Owner decision needed: which of the two below.
- Option 1, the print app asks Seramet for waiting tickets of its branch and prints them, with the same claim, approval and release as today (new authenticated pull endpoint on `src/server/printing-api.ts`; `local-print-bridge/server.mjs` polls). Needs a print app update on every till PC.
- Option 2, branch PC printing: the branch PC holds the branch's sales and prints locally (docs/hybrid/phase-6/OFFLINE_SALES_TRIAL.md); cash only while on, and not yet run on a real PC and printer.
- Version/liveness reporting implemented in the #521 candidate: signed service heartbeat and durable failure reports from standalone bridge 3.13.0. Await exact-head CI and real installed bridge confirmation (PRR-521-BRIDGE-3.13.0). This is not browser-free work dispatch.
- Acceptance: with every POS page closed, a QR order prints within a minute and no ticket prints twice over a 1,000-order run with the line cut and restored.

- ROADMAP-521-PRINT-AGENT update, 2027-01-02. PR #521 implements option 1 through the existing signed bridge report and reuses option 2 for offline operation. No extra staff workflow. See PRR-521-BRIDGE-3.14.0 for outstanding verification. The original choice above is superseded.
