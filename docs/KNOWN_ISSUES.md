# Known issues and evidence

| ID | Status | Description | Evidence / next step |
| --- | --- | --- | --- |
| KI-001 | Candidate validated, not deployed | Historical CI dependency audit, inventory fixture and interrupted menu-import browser failures. | [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); candidate-specific six checks passed on c72947e. Main-based docs PR #291 head 735690b5 failed dependency audit on 13 Dec ([CI run](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208)); cross-spawn critical/high and minimatch moderate findings, downstream checks skipped. Resolve using the separately approved stabilisation candidate, then validate exact release SHA. Do not claim production resolution. |
| KI-002 | Baseline identity verified; UI acceptance pending | Production at 88223c7a contains #280 unchanged in src/routes/marketplace.tsx. This does not include the new HC corrections. | [#280](https://github.com/Xmanuel01/seramet-connect/pull/280), [release gate](PRODUCTION_READINESS.md), [Worker evidence](PRP_CLOUDFLARE_EVIDENCE.md). |
| KI-003 | Reported; needs reproduction | Owner reported marketplace integration/order-entry complexity and prior missing Uber Eats orders/connection. | Reproduce against authorized branch and redacted diagnostics; separate UI discoverability from webhook/connection failures; do not replay live orders. |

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

### Uber Eats audit, 2026-12-15 | issue [#335](https://github.com/Xmanuel01/seramet-connect/issues/335)

Inspected at `a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff`. Verified facts unless marked otherwise.

- **KI-335-uber-menu-modifiers** (high, fix on branch, not deployed). [marketplace-service.ts L112, L145](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/marketplace/marketplace-service.ts#L112) sent every item with `modifierGroupIds: []` and no groups, although `menu_catalog_items.payload_json.modifierGroups` holds them (read by the guest menu). Expected: app menus carry the same required/optional choices. Branch: shared parser `src/lib/menu-modifier-groups.ts`, catalogue reader reads `payload_json`, builder exports groups and refuses inconsistent shared ids. Tests: `menu-modifiers.test.ts`. Remaining: inbound orders still need MODIFIER mappings (manual, like items) before acceptance; first publish must be previewed because Uber's full menu PUT replaces the live menu.
- **KI-335-uber-fulfilment-resolved** (medium, fix on branch, not deployed). `order.fulfillment_issues.resolved` mapped to UNKNOWN. Branch maps it to ORDER_UPDATED (fetch order, apply through `processIncomingOrderUpdate`) and adds the `ORDER_MODIFICATIONS` capability. Acceptance: sandbox resolution flow updates the held order without duplicating kitchen tickets.
- **KI-335-uber-order-contract** (P0, open, blocked on Uber). [adapter.ts accept/deny/cancel](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/delivery/uber-eats/adapter.ts) post to `/v1/delivery/order/{id}/accept|deny|cancel` with `ready_for_pickup_time`, `deny_reason`. Current public docs: `POST /v1/eats/orders/{id}/accept_pos_order` and `/deny_pos_order`, `POST /v1/eats/orders/{id}/cancel`. Hypothesis: older or partner-specific API family. Next step: owner obtains Uber's written API/version profile for the app; then migrate or document. Acceptance: accept, deny and cancel succeed on an Uber test store.
- **KI-335-uber-webhook-secret** (P0/P1, open, owner decision). [adapter.ts verifyUberWebhook](https://github.com/Xmanuel01/seramet-connect/blob/a0cd16d4c4a6ece5bba3881e3f67e6d7983141ff/src/integrations/delivery/uber-eats/adapter.ts) prefers `webhookSigningSecret` over `clientSecret`; Uber Eats documents the client secret as the HMAC key (Uber Direct uses a separate signing key). If the values differ, every genuine webhook fails. Next step: owner confirms the staging/production values match or removes the extra secret. Acceptance: signed sandbox webhook verifies.
