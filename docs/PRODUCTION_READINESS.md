# Current release evidence — 2026-12-13

Authoritative coordination: [#289](https://github.com/Xmanuel01/seramet-connect/issues/289). Existing [deployment guide](PRODUCTION_DEPLOYMENT_GUIDE.md), [architecture](PRODUCTION_ARCHITECTURE.md) and [readiness audit](PRODUCTION_READINESS_AUDIT.md) remain historical/reference documents; their schema-16 claims are not current verification.

- Marketplace redesign [#280](https://github.com/Xmanuel01/seramet-connect/pull/280) merged 2026-11-30 at 7d21ab11108975296760f91c0e1a3e4afc9344ed. Historical Cloudflare success on 9e51cc40 is not current live identity. Main baseline 88223c7a549339a43bdb9efb39f16d35da77596b is 21 commits ahead of merge. Do not redeploy the old commit as a rollback or assume main is marketplace-only.
- Stabilisation [#290](https://github.com/Xmanuel01/seramet-connect/pull/290) separate draft; all six candidate workflow conclusions observed successful for c72947e767ad89f80851e12f50cf5d96321a64a8. No merge/deploy implied.
- Source schema version 39; live parity, backup and rollback artifact still need verification. Staging waived/deferred by owner for pilot, not passed.
- Owner requested marketplace production deployment; exact candidate and release controls must still be satisfied. No Cloudflare deployment/dispatch action available in current session.

## Release checklist

- [ ] Read current live build identity via authorized Cloudflare dashboard and operational/ready endpoints.
- [ ] Compare live SHA to marketplace candidate; if already present, verify actual UI rather than redeploy.
- [ ] Identify all candidate changes; obtain exact-candidate approval through existing release mechanism and fresh required CI; exclude unrelated PRs.
- [ ] Verify schema/migration parity, binding health, backup/restore evidence and previous compatible immutable artifact.
- [ ] Deploy through existing authorized Cloudflare workflow; do not modify infrastructure or migrations for a UI-only change.
- [ ] Verify exact build and schema using scripts/verify-production-health.mjs, then read-only authenticated marketplace smoke: navigation, orders/history, store menu, integrations, closing permissions, no errors.
- [ ] Record deployment ID, build SHA, timestamps, checks and rollback decision in #289. If failed, follow existing rollback runbook; no synthetic live financial mutations.

Do not issue an approval token, bypass checks or promote an unrelated branch merely to publish this document.
