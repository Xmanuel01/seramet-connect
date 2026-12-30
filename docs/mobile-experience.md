# Seramet mobile experience — coverage and certification

Issue [#367](https://github.com/Xmanuel01/seramet-connect/issues/367), PR [#368](https://github.com/Xmanuel01/seramet-connect/pull/368).
Source baseline: `6cf4c17a983e14c95479dc421562e0dd28289a94`.

## Design and architecture

- Continue using Seramet semantic OKLCH theme tokens, Plus Jakarta Sans, light/dark mode, existing business logic and permissions. No alternate mobile backend or tenant assumptions.
- Shared application shell, permission-filtered shortcuts, safe areas and POS menu/order views are extended with responsive panel headers, metric cards, action wrapping, touch-sized buttons, compact filters and tabs, native-style modal sheets, input sizing and bounded popovers.
- Dashboard prioritises net sales on mobile; settings sections are horizontally scrollable, and setup steps remain reachable. Public guest screens retain their own restaurant branding.
- The responsive-table component uses real heading and cell contents to render straightforward lists as mobile cards with one set of controls. Complex/spanning/interactive-heading tables fall back to a keyboard-accessible scroll container. Accounting statements and permissions matrices remain matrices. Purpose-built mobile cards remain in place. Desktop uses existing table structure, styling and widths; print keeps table presentation.
- 2026-12-20 owner-approved phone redesign (ROADMAP-367-REDESIGN, v2 chat-app style): floating pill tab bar Home, POS, Orders, Reports, More (each still permission-filtered); a side panel (edge swipe or menu button; page slides right and blurs) with main pages, device-local Pinned and Recent pages, New order, Search and Settings; More and Settings open as bottom sheets that drag down to close; employee PIN sign-in has a deep-green top with SERAMET over a white keypad sheet, and administrator/invitation screens a brand band with the form on a sheet. Phones only (below 1024px); controls, labels and authentication are unchanged.
- No change to transactions, payment confirmation, API permissions, SQLite/PostgreSQL, hybrid phases, invoice/receipt templates or external integrations. No signed APK is supplied by this UI change.

## Source inventory

The following is a static inventory, not evidence that each route or feature passed a visual or functional test. The mobile browser suite dynamically discovers static routes from their declarations, checks widths of 320, 390 and 430 pixels, includes an inventory-detail address, checks public entry routes, and checks desktop navigation. Real authorized guest reservation/tracking and role-specific workflows still require dedicated evidence.

| Route                                   | Source                                                | Mobile treatment                                      |
| --------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------- |
| `/accounting`                           | `src/routes/accounting.tsx`                           | Redirect / canonical workspace                        |
| `/adjustments`                          | `src/routes/adjustments.tsx`                          | Redirect / canonical workspace                        |
| `/ai`                                   | `src/routes/ai.tsx`                                   | App shell, shared controls                            |
| `/approvals`                            | `src/routes/approvals.tsx`                            | App shell, shared controls; record-table adaptation   |
| `/assets`                               | `src/routes/assets.tsx`                               | Redirect / canonical workspace                        |
| `/attendance`                           | `src/routes/attendance.tsx`                           | Delegated workspace; inherited component presentation |
| `/audit-trail`                          | `src/routes/audit-trail.tsx`                          | Redirect / canonical workspace                        |
| `/balance-sheet`                        | `src/routes/balance-sheet.tsx`                        | Redirect / canonical workspace                        |
| `/bar`                                  | `src/routes/bar.tsx`                                  | App shell, shared controls; record-table adaptation   |
| `/branches`                             | `src/routes/branches.tsx`                             | App shell, shared controls; record-table adaptation   |
| `/breakages`                            | `src/routes/breakages.tsx`                            | Redirect / canonical workspace                        |
| `/budgets`                              | `src/routes/budgets.tsx`                              | Redirect / canonical workspace                        |
| `/campaigns`                            | `src/routes/campaigns.tsx`                            | App shell, shared controls                            |
| `/cash-flow`                            | `src/routes/cash-flow.tsx`                            | Redirect / canonical workspace                        |
| `/categories`                           | `src/routes/categories.tsx`                           | App shell, shared controls                            |
| `/command-centre`                       | `src/routes/command-centre.tsx`                       | App shell, shared controls; record-table adaptation   |
| `/complaints`                           | `src/routes/complaints.tsx`                           | App shell, shared controls                            |
| `/cookbook`                             | `src/routes/cookbook.tsx`                             | App shell, shared controls                            |
| `/cost-centres`                         | `src/routes/cost-centres.tsx`                         | Redirect / canonical workspace                        |
| `/cost-control`                         | `src/routes/cost-control.tsx`                         | App shell, shared controls; record-table adaptation   |
| `/credit-notes`                         | `src/routes/credit-notes.tsx`                         | Redirect / canonical workspace                        |
| `/crm-pipeline`                         | `src/routes/crm-pipeline.tsx`                         | App shell, shared controls                            |
| `/crm`                                  | `src/routes/crm.tsx`                                  | App shell, shared controls                            |
| `/customers`                            | `src/routes/customers.tsx`                            | App shell, shared controls                            |
| `/daily-sales-journal`                  | `src/routes/daily-sales-journal.tsx`                  | Redirect / canonical workspace                        |
| `/decisions`                            | `src/routes/decisions.tsx`                            | Redirect / canonical workspace                        |
| `/delivery`                             | `src/routes/delivery.tsx`                             | App shell, shared controls                            |
| `/depreciation`                         | `src/routes/depreciation.tsx`                         | Redirect / canonical workspace                        |
| `/design-system`                        | `src/routes/design-system.tsx`                        | App shell, shared controls; record-table adaptation   |
| `/employees`                            | `src/routes/employees.tsx`                            | App shell, shared controls; record-table adaptation   |
| `/enterprise`                           | `src/routes/enterprise.tsx`                           | App shell, shared controls; record-table adaptation   |
| `/expenses`                             | `src/routes/expenses.tsx`                             | Delegated workspace; inherited component presentation |
| `/feedback`                             | `src/routes/feedback.tsx`                             | App shell, shared controls; record-table adaptation   |
| `/finance`                              | `src/routes/finance.tsx`                              | App shell, shared controls; record-table adaptation   |
| `/general-ledger`                       | `src/routes/general-ledger.tsx`                       | Delegated workspace; inherited component presentation |
| `/gift-cards`                           | `src/routes/gift-cards.tsx`                           | App shell, shared controls; record-table adaptation   |
| `/guest-service`                        | `src/routes/guest-service.tsx`                        | Delegated workspace; inherited component presentation |
| `/guest/$restaurant/account`            | `src/routes/guest.$restaurant.account.tsx`            | Public guest shell; existing restaurant branding      |
| `/guest/$restaurant/`                   | `src/routes/guest.$restaurant.index.tsx`              | Public guest shell; existing restaurant branding      |
| `/guest/$restaurant/menu`               | `src/routes/guest.$restaurant.menu.tsx`               | Public guest shell; existing restaurant branding      |
| `/guest/$restaurant/reservation/$token` | `src/routes/guest.$restaurant.reservation.$token.tsx` | Public guest shell; existing restaurant branding      |
| `/guest/$restaurant/reserve`            | `src/routes/guest.$restaurant.reserve.tsx`            | Public guest shell; existing restaurant branding      |
| `/guest/$restaurant/track/$token`       | `src/routes/guest.$restaurant.track.$token.tsx`       | Public guest shell; existing restaurant branding      |
| `/guest/$restaurant`                    | `src/routes/guest.$restaurant.tsx`                    | Public guest shell; existing restaurant branding      |
| `/host`                                 | `src/routes/host.tsx`                                 | Delegated workspace; inherited component presentation |
| `/`                                     | `src/routes/index.tsx`                                | App shell, shared controls; record-table adaptation   |
| `/integrations`                         | `src/routes/integrations.tsx`                         | App shell, shared controls                            |
| `/inventory-items`                      | `src/routes/inventory-items.tsx`                      | App shell, shared controls                            |
| `/inventory`                            | `src/routes/inventory.tsx`                            | App shell, shared controls; record-table adaptation   |
| `/invoices`                             | `src/routes/invoices.tsx`                             | App shell, shared controls; record-table adaptation   |
| `/items/$sku`                           | `src/routes/items.$sku.tsx`                           | App shell, shared controls; record-table adaptation   |
| `/kitchen-analytics`                    | `src/routes/kitchen-analytics.tsx`                    | App shell, shared controls; record-table adaptation   |
| `/kitchen`                              | `src/routes/kitchen.tsx`                              | App shell, shared controls                            |
| `/leave`                                | `src/routes/leave.tsx`                                | Redirect / canonical workspace                        |
| `/login`                                | `src/routes/login.tsx`                                | Auth / installer entry                                |
| `/loyalty`                              | `src/routes/loyalty.tsx`                              | App shell, shared controls                            |
| `/marketing`                            | `src/routes/marketing.tsx`                            | Redirect / canonical workspace                        |
| `/marketplace`                          | `src/routes/marketplace.tsx`                          | App shell, shared controls; record-table adaptation   |
| `/menu-images`                          | `src/routes/menu-images.tsx`                          | App shell, shared controls; record-table adaptation   |
| `/menu-import`                          | `src/routes/menu-import.tsx`                          | App shell, shared controls; record-table adaptation   |
| `/notifications`                        | `src/routes/notifications.tsx`                        | Redirect / canonical workspace                        |
| `/online-orders`                        | `src/routes/online-orders.tsx`                        | App shell, shared controls; record-table adaptation   |
| `/orders`                               | `src/routes/orders.tsx`                               | App shell, shared controls                            |
| `/par`                                  | `src/routes/par.tsx`                                  | Redirect / canonical workspace                        |
| `/payables`                             | `src/routes/payables.tsx`                             | Delegated workspace; inherited component presentation |
| `/payment-control`                      | `src/routes/payment-control.tsx`                      | App shell, shared controls                            |
| `/payroll`                              | `src/routes/payroll.tsx`                              | App shell, shared controls; record-table adaptation   |
| `/pending`                              | `src/routes/pending.tsx`                              | App shell, shared controls; record-table adaptation   |
| `/people`                               | `src/routes/people.tsx`                               | App shell, shared controls; record-table adaptation   |
| `/performance`                          | `src/routes/performance.tsx`                          | App shell, shared controls; record-table adaptation   |
| `/period-close`                         | `src/routes/period-close.tsx`                         | App shell, shared controls; record-table adaptation   |
| `/pos-login`                            | `src/routes/pos-login.tsx`                            | Auth / installer entry                                |
| `/pos`                                  | `src/routes/pos.tsx`                                  | App shell, shared controls                            |
| `/prep`                                 | `src/routes/prep.tsx`                                 | App shell, shared controls                            |
| `/prime-cost`                           | `src/routes/prime-cost.tsx`                           | Delegated workspace; inherited component presentation |
| `/privacy-requests`                     | `src/routes/privacy-requests.tsx`                     | App shell, shared controls; record-table adaptation   |
| `/procurement`                          | `src/routes/procurement.tsx`                          | App shell, shared controls; record-table adaptation   |
| `/production`                           | `src/routes/production.tsx`                           | App shell, shared controls; record-table adaptation   |
| `/profit-loss`                          | `src/routes/profit-loss.tsx`                          | Redirect / canonical workspace                        |
| `/purchase-orders`                      | `src/routes/purchase-orders.tsx`                      | App shell, shared controls; record-table adaptation   |
| `/qr-management`                        | `src/routes/qr-management.tsx`                        | App shell, shared controls                            |
| `/receipts`                             | `src/routes/receipts.tsx`                             | App shell, shared controls; record-table adaptation   |
| `/receivables`                          | `src/routes/receivables.tsx`                          | Delegated workspace; inherited component presentation |
| `/receiving`                            | `src/routes/receiving.tsx`                            | App shell, shared controls; record-table adaptation   |
| `/recipes`                              | `src/routes/recipes.tsx`                              | App shell, shared controls; record-table adaptation   |
| `/reconciliation`                       | `src/routes/reconciliation.tsx`                       | Redirect / canonical workspace                        |
| `/recruitment`                          | `src/routes/recruitment.tsx`                          | Redirect / canonical workspace                        |
| `/refunds`                              | `src/routes/refunds.tsx`                              | App shell, shared controls                            |
| `/register`                             | `src/routes/register.tsx`                             | Auth / installer entry                                |
| `/reports`                              | `src/routes/reports.tsx`                              | App shell, shared controls                            |
| `/requisitions`                         | `src/routes/requisitions.tsx`                         | App shell, shared controls; record-table adaptation   |
| `/reservations`                         | `src/routes/reservations.tsx`                         | Delegated workspace; inherited component presentation |
| `/returns`                              | `src/routes/returns.tsx`                              | Redirect / canonical workspace                        |
| `/riders`                               | `src/routes/riders.tsx`                               | Redirect / canonical workspace                        |
| `/schedule`                             | `src/routes/schedule.tsx`                             | Delegated workspace; inherited component presentation |
| `/segments`                             | `src/routes/segments.tsx`                             | App shell, shared controls                            |
| `/seramet-printers`                     | `src/routes/seramet-printers.tsx`                     | App shell, shared controls; record-table adaptation   |
| `/seramet-setup`                        | `src/routes/seramet-setup.tsx`                        | App shell, shared controls; record-table adaptation   |
| `/settings`                             | `src/routes/settings.tsx`                             | App shell, shared controls; record-table adaptation   |
| `/setup`                                | `src/routes/setup.tsx`                                | App shell, shared controls                            |
| `/staff-login`                          | `src/routes/staff-login.tsx`                          | Auth / installer entry                                |
| `/statements`                           | `src/routes/statements.tsx`                           | Delegated workspace; inherited component presentation |
| `/stock-count`                          | `src/routes/stock-count.tsx`                          | App shell, shared controls; record-table adaptation   |
| `/stock-detail`                         | `src/routes/stock-detail.tsx`                         | Redirect / canonical workspace                        |
| `/stock-losses`                         | `src/routes/stock-losses.tsx`                         | App shell, shared controls                            |
| `/store-issues`                         | `src/routes/store-issues.tsx`                         | App shell, shared controls; record-table adaptation   |
| `/supplier-bills`                       | `src/routes/supplier-bills.tsx`                       | App shell, shared controls; record-table adaptation   |
| `/supplier-performance`                 | `src/routes/supplier-performance.tsx`                 | Redirect / canonical workspace                        |
| `/suppliers`                            | `src/routes/suppliers.tsx`                            | App shell, shared controls; record-table adaptation   |
| `/system-health`                        | `src/routes/system-health.tsx`                        | App shell, shared controls                            |
| `/tables`                               | `src/routes/tables.tsx`                               | Delegated workspace; inherited component presentation |
| `/tasks`                                | `src/routes/tasks.tsx`                                | Redirect / canonical workspace                        |
| `/tax-centre`                           | `src/routes/tax-centre.tsx`                           | Redirect / canonical workspace                        |
| `/transfers`                            | `src/routes/transfers.tsx`                            | App shell, shared controls; record-table adaptation   |
| `/trial-balance`                        | `src/routes/trial-balance.tsx`                        | Redirect / canonical workspace                        |
| `/vouchers`                             | `src/routes/vouchers.tsx`                             | App shell, shared controls; record-table adaptation   |
| `/waitlist`                             | `src/routes/waitlist.tsx`                             | Delegated workspace; inherited component presentation |
| `/warehouses`                           | `src/routes/warehouses.tsx`                           | App shell, shared controls; record-table adaptation   |
| `/wastage`                              | `src/routes/wastage.tsx`                              | Redirect / canonical workspace                        |

## Validation and release gate

- Run `npm run typecheck`, targeted ESLint, `npm run test`, `npm run build` and existing protected release checks.
- Focused: `npm run test:e2e -- tests/e2e/mobile-all-pages.spec.ts`. Test uses the disposable loopback fixture only. Full runner also includes the suite.
- GitHub browser run [50474101136](https://github.com/Xmanuel01/seramet-connect/actions/runs/50474101136) at `890b8288`: 104/108 application route addresses passed the three-width checks, including POS; four failed at 320px (General Ledger, Daily Sales Journal redirect, printers, settings). Public sign-in/guest entry and desktop navigation assertions passed. Overall 80 tests passed, one failed, one skipped. The follow-up constrains implicit grid tracks, ledger account selector, settings navigation and printer form/preview sizing; no overflow is hidden. Exact-head rerun required. CI runs the same mobile suite in a separate parallel job to avoid repeating it in the full operational suite; local full runner still includes it.
- The local executor lacks a working Chromium executable; no physical device or screenshot certification claimed. Full browser run must succeed and failed layouts must be fixed before promotion.
- Require mobile route/role workflow checks, physical iOS/Android installation, invitation flow, signed Android binary, finance/printing parity, unchanged desktop, and rollback evidence as applicable. Do not merge or deploy without exact-candidate owner approval.
