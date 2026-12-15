# Hardcoded features and configuration register

Baseline inspected: `88223c7a549339a43bdb9efb39f16d35da77596b` (2026-12-13). Scope: marketplace UI and configuration parser; initial route sampling elsewhere is not a complete audit. Evidence links are pinned to the inspected commit. Status: Open = verified finding, Review = fixed value whose necessity must be assessed, Validated = fixed with exact-candidate evidence, Deployed = live verification. Business configuration should be stored in existing scoped settings when possible; do not replace protocol constants, money precision or safety limits with arbitrary tenant settings.

| ID | Priority / status | Evidence (source and lines) | Current behavior | Remediation and acceptance |
| --- | --- | --- | --- | --- |
| HC-001 | High / Open | [marketplace.tsx L129](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L129), [types.ts L207](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/integrations/marketplace/types.ts#L207) | UI initializes 25 min independently of existing defaultPrepMinutes parser (fallback 25). | Reuse store configuration on order selection; clamp to configured maximum; test two stores and scope changes. |
| HC-002 | Medium / Open | [marketplace.tsx L115–117](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L115-L117) | Default pause 30 min, immediate start. | Scoped operational default with explicit override; test persistence and provider validation. |
| HC-003 | Medium / Open | [marketplace.tsx L115–117](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L115-L117), [L1072–1085](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L1072-L1085) | Items unavailable until manually restored by default; fixed 30/60 min, midnight, manual options. | Consider configurable default/custom duration; test restoration, timezone and provider behavior. |
| HC-004 | Medium / Open | [marketplace.tsx L1478–1503](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L1478-L1503) | Pause start choices now/15/30/60 min; duration 30/60 min, midnight or manual. | Support validated custom schedules where supported; test DST/business timezone and scheduled execution. |
| HC-005 | Medium / Review | [marketplace.tsx L260](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L260) | SLA fallback 20 min; connection slaWarningMinutes override exists. | Expose/reuse existing policy; test inherited and explicit thresholds. |
| HC-006 | Low / Review | [marketplace.tsx L210–220](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L210-L220) | 15s visible sync, 30s countdown refresh. | Keep platform-controlled unless load/latency evidence justifies change; test hidden tab and cleanup. |
| HC-007 | Low / Review | [marketplace.tsx L690–704](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L690-L704), [L782–795](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L782-L795) | Minimum prep 1 min, maximum configurable. | Retain safety bound unless provider requirements demand variation; verify server enforcement. |
| HC-008 | Low / Review | [marketplace.tsx L568–575](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L568-L575), [L862–874](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L862-L874) | Fixed tab names and order status vocabulary. | Keep canonical states; review duplication and localization separately; test access and provider mapping. |
| HC-009 | Medium / Review | [MarketplaceConnections.tsx L77–105](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/components/app/MarketplaceConnections.tsx#L77-L105) | Five fixed connection setup steps with real completion state. | Evaluate provider-specific readiness steps; test supported/unsupported capabilities, no false success. |
| HC-010 | Low / Review | [marketplace.tsx L275–289](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L275-L289) | Closed-order visibility tied to current business day outside History. | Verify operational expectations and boundary behavior before changing; test midnight and timezone. |
| HC-011 | Low / Review | [marketplace.tsx L132](https://github.com/Xmanuel01/seramet-connect/blob/88223c7a549339a43bdb9efb39f16d35da77596b/src/routes/marketplace.tsx#L132) | All-marketplaces selection initially true. | Review accidental bulk-action risk; test explicit scope and confirmation. |

Provider and store lists, tenant/branch, currency/timezone, max prep, capabilities, permissions and diagnostic/order values are data-driven in the reviewed UI. Unsupported rejection requires external-app confirmation. No dummy orders were identified in inspected UI. No code fix is implied by this register. All entries are unassigned pending approved implementation; tracking: [#289](https://github.com/Xmanuel01/seramet-connect/issues/289). When closing, append issue/PR, test evidence, commit and deployed build where applicable.

## Candidate update | 2026-12-13

HC-001 through HC-011: marketplace engineering, under review on [#295](https://github.com/Xmanuel01/seramet-connect/pull/295),
issues #289 and #292. Supersedes initial unassigned status. See
[per-ID decisions and test evidence](https://github.com/Xmanuel01/seramet-connect/blob/f93b43b27f733db632f0b65887419d813b8d48f6/docs/PRP_MARKETPLACE_REMEDIATION.md).
Preparation, pause, restoration and SLA settings are persisted per connection;
canonical states and bounded technical refresh remain separate from business policy.
Incorrect store or provider targeting and lost updates can disrupt service. Seven
review findings addressed at 825c161a and 260cad37, including same-store relink,
modifier-only timers, retry identity, provider guards and partial outcomes.
The authenticated embedded PostgreSQL regression verified persisted tenant revision,
conflict rejection and rollback on audit failure. No live provider operation tested.
Require current browser, provider and [release gates](PRODUCTION_READINESS.md)
before closing the entries.

## New entry template

ID; module; priority; status; inspected SHA; exact path/lines; current value; classification (business policy, technical constant, mock, safety invariant); impact; proposed remediation; acceptance tests; issue/PR; owner; validation/deployment evidence.

## Uber Eats adapter | 2026-12-15 | issue [#335](https://github.com/Xmanuel01/seramet-connect/issues/335)

Inspected at `a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff` against current public Uber docs (money fields are integer amounts in the ISO 4217 currency's smallest unit).

| ID | Priority / status | Evidence | Current behavior | Remediation and acceptance |
| --- | --- | --- | --- | --- |
| HC-335-uber-currency-default | High / Review (fix on branch `fix/uber-eats-audit-code-fixes`) | [adapter.ts L517](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/delivery/uber-eats/adapter.ts#L517) | Order with no total `currency_code` became KES. Classification: business assumption. | Branch refuses the order (VALIDATION). Test: pass-3 "refuses an Uber order whose total has no currency". Not live-verified. |
| HC-335-uber-minor-unit | High / Review (same branch) | [adapter.ts L841–847](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/delivery/uber-eats/adapter.ts#L841-L847), [types.ts L241](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/marketplace/types.ts#L241) | Fixed ×100 (or connection override) for order reads, menu upload and price updates. | Branch derives factor from the order/menu/item currency via `minorDigits`; the connection's `currencyMinorUnitFactor` is no longer read by Uber (still parsed in config; remove or document in a follow-up). Tests: UGX order and UGX menu cases. |
| HC-335-uber-scheduled-heuristic | Medium / Open, blocked | [adapter.ts L430, L511–516](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/delivery/uber-eats/adapter.ts#L430) | Ready time ≥ 60 min after placement marks an order scheduled. | Not changed: v2 Get Order documents no scheduled field and `orders.scheduled.notification` applies only to API v1.0.0 stores, so the rule may be the only v2 signal. Blocker: Uber confirmation of how scheduled orders appear for this app's API version. Acceptance: sandbox scheduled and long-prep orders classified correctly. Owner: Xmanuel01. |
| HC-335-uber-suspend-sentinel | Low / Review | [adapter.ts L649, L683](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/delivery/uber-eats/adapter.ts#L649) | Unavailable items suspended until 4102444799 (2099-12-31). | Valid per Uber (any future time suspends); name the constant or use a known restore time. |
