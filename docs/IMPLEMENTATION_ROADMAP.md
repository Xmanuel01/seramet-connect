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
