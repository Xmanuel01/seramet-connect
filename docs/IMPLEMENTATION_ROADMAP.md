# Engineering implementation roadmap

This is a proposed work queue, not blanket implementation or release approval.

1. Production release readiness: follow #289; verify exact live SHA/schema/rollback and identify marketplace candidate without bundling unrelated changes. Keep #290 separate until authorized.
2. Marketplace hardcoding: HC-001 first, then HC-002–005; evaluate HC-006–011 before changing invariants. Use existing settings/config parser; no unrelated redesign.
3. System-wide audit: inventory source paths, trace UI → service/API → persistence → external provider, identify hardcoded business policy, fake/placeholder behavior, dead controls, incomplete workflows and duplicated authority. Record verified findings with exact evidence; distinguish legitimate constants and fixtures.
4. Remediation batches: prioritize P0 security/data integrity and P1 core operations, then UX and technical maintenance. Require per-module tests, permissions and tenant isolation checks.
5. Release: link PRs, exact SHA CI, approval, health and rollback. Update registers only on evidence.

## Coverage matrix (initial, not exhaustive)

| Module | Current coverage | Next inspection |
| --- | --- | --- |
| Marketplace / integrations | Scoped UI and config review | Provider adapters, webhook, outbox, settings, settlement |
| POS | Initial route sample | Order lifecycle, price/tax, discount, offline/print |
| Inventory / procurement | Initial inventory route sample | Units, valuation, stock rules, suppliers, purchasing |
| Delivery / riders | Initial route sample | Fees, custody, dispatch, settlements |
| Finance | Initial period-close route sample | Journals, tax, currency, reconciliation, closing |
| CRM | Initial route sample | Customer identity, credits, loyalty |
| Settings / access | Initial route sample | Role enforcement, preferences, configuration persistence |
| HR / payroll | Not audited | Discover actual module paths and capabilities |
| Reporting / dashboard | Not audited | Discover actual paths, filters, data authority |
| Guest, reservations, KDS, printing | Not audited | Workflow, device access, reliability |
| Security / infrastructure | Existing docs and schema marker only | Auth, secrets, isolation, queue, backup, deployment |

Workflow: Backlog → Approved → In progress → Review → Validated → Deployed. GitHub issues track execution; documents retain durable evidence. Create a scoped issue/PR for approved batches rather than one sweeping refactor.
