# Current release evidence — 2026-12-13

Authoritative coordination: [#289](https://github.com/Xmanuel01/seramet-connect/issues/289). Existing [deployment guide](PRODUCTION_DEPLOYMENT_GUIDE.md), [architecture](PRODUCTION_ARCHITECTURE.md) and [readiness audit](PRODUCTION_READINESS_AUDIT.md) remain historical/reference documents; their schema-16 claims are not current verification.

- Marketplace redesign [#280](https://github.com/Xmanuel01/seramet-connect/pull/280) merged 2026-11-30 at 7d21ab11108975296760f91c0e1a3e4afc9344ed. Historical Cloudflare success on 9e51cc40 is not current live identity. Main baseline 88223c7a549339a43bdb9efb39f16d35da77596b is 21 commits ahead of merge. Do not redeploy the old commit as a rollback or assume main is marketplace-only.
- Stabilisation [#290](https://github.com/Xmanuel01/seramet-connect/pull/290) separate draft; all six candidate workflow conclusions observed successful for c72947e767ad89f80851e12f50cf5d96321a64a8. No merge/deploy implied.
- Source schema version 39 on main (live: 39, read-only check 2026-12-13). Branch `hardening/production-audit-20261213` raises it to 40 (migration 0040, foreign-key indexes); production health will report a stale schema until 0040 is applied with owner approval. Backup and rollback artifact still need verification. Staging waived/deferred by owner for pilot, not passed.
- Owner requested marketplace production deployment; exact candidate and release controls must still be satisfied. No Cloudflare deployment/dispatch action available in current session.

## Release checklist

- [ ] Read current live build identity via authorized Cloudflare dashboard and operational/ready endpoints.
- [ ] Compare live SHA to marketplace candidate; if already present, verify actual UI rather than redeploy.
- [ ] Identify all candidate changes; obtain exact-candidate approval through existing release mechanism and fresh required CI; exclude unrelated PRs.
- [ ] Verify schema/migration parity, binding health, backup/restore evidence and previous compatible immutable artifact.
- [ ] Deploy through existing authorized Cloudflare workflow; do not modify infrastructure or migrations for a UI-only change.
- [ ] Verify exact build and schema using the invocation below, then read-only authenticated marketplace smoke: navigation, orders/history, store menu, integrations, closing permissions, no errors.
- [ ] Record deployment ID, build SHA, timestamps, checks and rollback decision in #289. If failed, follow existing rollback runbook; no synthetic live financial mutations.

Do not issue an approval token, bypass checks or promote an unrelated branch merely to publish this document.

## Health check invocation

From the exact approved candidate checkout, set the verified HTTPS production origin and full 40-character commit SHA associated with the approved Cloudflare deployment (obtain it independently from the release record and Cloudflare deployment metadata; do not copy the health response as the expected identity). Example PowerShell:

```powershell
$env:SERAMET_PUBLIC_ORIGIN = 'https://pos.seramet.co.ke'
$env:SERAMET_EXPECTED_BUILD_ID = '<approved full 40-character Git SHA>'
npm run verify:production
```

Replace the placeholder before running. The script reads the expected schema from the candidate source and checks operational and ready endpoints. A pass does not certify physical devices or live provider transactions.

## PRR-289-marketplace-release — blocked (2026-12-13, high)

Owner requested merge of documentation PR #291 and marketplace deployment. Inspected head 735690b5b654266fbc8c7aa8f043656900b1df00: [Seramet CI run 49084874208](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208) failed dependency audit, with cross-spawn critical/high and minimatch moderate findings; downstream validation skipped. CRM and recovery fixture jobs passed. The documentation diff is limited to eight Markdown files; the base dependency problem is tracked by KI-001 and separate PR #290. Cloudflare bot [reported success for the PR branch build](https://github.com/Xmanuel01/seramet-connect/pull/291#issuecomment-7668581993) at 08:03 UTC, but current production routing/build, schema and rollback remain unverified. Attempted read-only requests to live/operational/ready endpoints via available web access; retrieval unavailable, not evidence of site downtime. No Cloudflare deployment or workflow dispatch capability available. Impact: cannot certify or intentionally promote the current candidate. Next: review and authorize #290 independently, rerun required checks on the actual release candidate, verify live identity and compatible rollback, then use authorized Cloudflare release path and record deployment evidence. Do not bypass CI or promote the docs branch as a release workaround.

## PRR-AUDIT-2026-12-13 — evidence pending (2026-12-13, high)

Source: external production audit and fact-check (2026-12-13), mapped in [PRODUCTION_AUDIT_RESPONSE_2026-12-13.md](PRODUCTION_AUDIT_RESPONSE_2026-12-13.md). Code and test changes are on branch `hardening/production-audit-20261213` (draft PR). Attempted: read-only checks of the live Supabase project and Cloudflare worker list; no production writes. Blocker: the items below need the owner's accounts. Impact: production cannot be called audit-clean until each has deployed evidence.

- **PRR-AUDIT-MIGRATION-0040** — apply migration 0040 to production after approval; acceptance: health `schemaVersion` 40, `ok: true`.
- **PRR-AUDIT-PROVENANCE** — after deploy, `npm run verify:production` passes and records `workerVersion.id` with the matching `buildId`.
- **PRR-AUDIT-CRON** — confirm the live cron trigger; see TD-009.
- **PRR-AUDIT-BACKUP-SCHEMA** — decide retention of schema `backup_test_tenants_20261126` (13 MB; no API-role access).
- **PRR-AUDIT-RESTORE** — record Supabase recovery points/PITR and R2 versioning, then one rehearsal per [PRODUCTION_BACKUP_RESTORE_RUNBOOK.md](PRODUCTION_BACKUP_RESTORE_RUNBOOK.md).
- **PRR-AUDIT-METRICS** — one normal trading week of Cloudflare request, CPU, queue backlog and DLQ figures as a baseline.
- **PRR-AUDIT-AUTH-TOGGLE** — enable leaked-password protection in Supabase Auth.
