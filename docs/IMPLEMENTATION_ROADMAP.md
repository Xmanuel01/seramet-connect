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


### ROADMAP-367 — Mobile application delivery and page certification

- Date: 2026-12-19. Owner: mobile experience workstream, [#367](https://github.com/Xmanuel01/seramet-connect/issues/367). Baseline: `ea2630b8bc9c4cf584fc305a75c8703d3c9196e7`.
- Status: implemented shared adaptive presentation and page-specific refinements on PR #368; browser/device acceptance remains open. The original semantic theme, permissions, desktop layout and hybrid boundaries are retained. See [mobile coverage](mobile-experience.md).
- Outstanding: rerun all-route browser audit after addressing four 320px findings in the first real CI run (KI-367-NARROW); real-phone install and invitation acceptance, signed Android APK and website distribution (no artifact exists yet). The iPhone install path is the existing web manifest and home-screen web app, not a native application. No offline capability or successful native installation is implied by this UI work.
- Acceptance: 320–430px viewport and tablet coverage, representative role tests, unchanged desktop/printing/financial behaviours, physical iOS and Android install and launch, invitation tokens consumed only by existing authorised flow, signed APK verified before publication. Do not alter the six-phase hybrid programme.

- Android follow-up: dedicated app shell, packaging and owner-controlled signing workflow prepared. Certified mobile parent `130ba8128fdcf4f181ce920a38bbb32102f9f61c` passed all 7 workflows; four narrow regressions passed the dedicated job (108/108 addresses). Configure protected signing identity and certify the exact APK before publishing; see [Android release runbook](android-release.md).
