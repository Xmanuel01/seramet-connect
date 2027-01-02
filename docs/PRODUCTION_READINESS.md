# Current release evidence — 2026-12-13

## Current disposition: promotion blocked

### PRR-289-mixed-shift

2026-12-21, [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), base
`47967d91`. Local accelerated shift passed twice; production endurance gate remains
open (high, QA). Run from the repository root with Node supporting node:sqlite:

```powershell
$env:SERAMET_ENDURANCE_ORDERS = '300'
try {
  npx vitest run src/finance/full-day-simulation.test.ts -t mixed-payment --silent=false --reporter=verbose
} finally {
  Remove-Item Env:SERAMET_ENDURANCE_ORDERS
}
```

Disposable migrated SQLite, one sequential cashier, repository commands, no live payments.
150 takeaway and 150 dine-in orders, one line each, 30 split between cash and M-Pesa.
Both runs: 300 invoices paid, 300 receipts, 330 payments, 30 duplicate retries recognized.
Amounts in KES: cash 120 / 134,675; manual M-Pesa 150 / 178,575; card 30 / 39,300;
bank 30 / 36,850. Invoiced and collected 389,400, opening float 5,000, drawer
139,675 expected and counted, zero variance or open bills. Revenue, receivables, clearing
and drawer ledger assertions passed. Cash-only bills included change.

Open through close and reload: 128.32 s with concurrent type checking; repeat 109.46 s
including 294 ms to close. Repeat additionally verified each database invoice total,
paid amount, confirmed allocations and unique receipt numbers. Command p95 (ms):
kitchen 186, invoice 228, settlement 258. First vs last 25 orders: 0.964 vs 17.252 s
on repeat (TD-370-WORKING-SET). See KI-289-pending-allocation for separate pending path.
No HTTP, real printers, provider callbacks, stock recipes, credit accounts or outages
exercised. Still require a disposable four-terminal PostgreSQL test on the release
candidate for 14 real hours and at least 1,000 sales with PRP 9 thresholds and full
reconciliation before full-day certification.

### Baseline checkpoint

This checkpoint supersedes the pre-merge notes below. [Owner approval](https://github.com/Xmanuel01/seramet-connect/pull/290#issuecomment-7670373955)
for a78e3b10 was verified and [#290](https://github.com/Xmanuel01/seramet-connect/pull/290)
merged through protection at 10:14:57 UTC. Main 268fb9e431ee99d4f23b14361e03bd3728ea2eb1
and the approved head have identical tree f37f373c1a9094754dc1219c900a10f20cbb306f.
[Post-merge CI](https://github.com/Xmanuel01/seramet-connect/actions/runs/49097141266)
passed. **Not deployed**: [PRR-289-infrastructure-verification](PRP_CLOUDFLARE_EVIDENCE.md)
records the R2 subscription blocker and exact retry gates. No staging or new resources.

[#291](https://github.com/Xmanuel01/seramet-connect/pull/291) synced to main:
1c48ad02966581ff989099a1b2616a7b7c645ec4, eight Markdown files only,
[CI passed](https://github.com/Xmanuel01/seramet-connect/actions/runs/49097201259).
Separate exact owner approval outstanding. All seven workflow IDs below passed
on #295 at 07d47a31. After retargeting to main and synchronizing, head
bf52bd505430200269253e7956f449e53242cb0f has identical tree
def98e01d7b526faac391d52358c35b04f57a829. Check that head independently;
refresh again if main advances. Require separate approval and successful
deployment before authenticated marketplace smoke. No live acceptance claimed.

## PRR-443-PASSWORD-RESET-LINK, 2026-12-28, open

- **Owner and PR:** Xmanuel01, [#443](https://github.com/Xmanuel01/seramet-connect/pull/443). Module: account sign-in. Severity: medium.
- **Blocker:** the Supabase project's allowed redirect addresses can't be read with the access used for this work. Whether `https://pos.seramet.co.ke/reset-password` is allowed is unknown.
- **Impact if it is not:** the emailed link opens the site's default page and the password is not reset. Changing a password while signed in is not affected.
- **Next step (owner):** in Supabase, Authentication > URL Configuration, add that address under Redirect URLs.
- **Acceptance:** after release, one real owner account asks for a link, sets a new password from it and signs in; the old password is refused and other devices are signed out.

## PRR-330-BRIDGE-ROLLOUT, 2026-12-15, open

Receipt-logo fix (KI-330-RECEIPT-LOGO-RASTER, [#330](https://github.com/Xmanuel01/seramet-connect/issues/330)) bumps the Windows print
bridge to 3.6.0. Merging to main triggers _Publish Windows Print Bridge_, which
must succeed before the Printers page download link (now v3.6.0) works. Till
PCs on 3.5.0 or older keep printing without the logo on image-mode printers
until updated with the Update button. Acceptance: release `print-bridge-v3.6.0`
exists with checksum; one 58mm and one 80mm image-mode printer and one
text-mode printer print a test bill with the logo centred above the header and
no clipping; a 3.5.0 bridge still prints the same test without the logo. Not
deployed; no production or physical print claimed.

Bridge 3.6.0 also carries the text-mode bold headings and double-size titles
(KI-330-SLIP-DETAILS). Acceptance adds: on one 58mm and one 80mm text-mode
printer with "Bold headings and large titles" ticked, INVOICE / RECEIPT /
KITCHEN ORDER / BAR ORDER print double size and centred, RECEIPT keeps
"[ PAID ]" on the same line, and nothing wraps or clips. Existing printers saved
with bold off must be switched on per printer by an administrator.

## PRR-413-BRIDGE-3.8.0, 2026-12-25, open

[PR #413](https://github.com/Xmanuel01/seramet-connect/pull/413) bumps the Windows print bridge to 3.8.0 (text-mode bold
pay lines, KI-413-TEXT-MODE-BOLD-PAY-LINES). Merging to main triggers _Publish Windows Print Bridge_,
which must succeed before the Printers page download and Update button work. The logo fix
(KI-413-RECEIPT-LOGO-EDGES) is server-side and needs no bridge update. No migration. Rollback: revert
the merge; an installed 3.8.0 bridge keeps printing with the previous site. Acceptance: release
`print-bridge-v3.8.0` exists with its checksum, the Westlands cashier PC updates, and a printed bill
shows the clean logo and the bold till, amount and grand total lines.

## PRR-406-BRIDGE-3.7.0, 2026-12-24, open

Update 2026-12-24: merged as `f14a17b1`; Cloudflare build succeeded; `print-bridge-v3.7.0` published
with its checksum at 13:05 UTC. Physical print at Ngong not yet confirmed.

Fix for KI-406-BRIDGE-TOKEN-LOST ([#406](https://github.com/Xmanuel01/seramet-connect/issues/406)) bumps the Windows print bridge to 3.7.0. Merging to main
triggers _Publish Windows Print Bridge_, which must succeed before the Printers page download
works. It also ships the Roboto rendering added after 3.6.0. No migration. Bridges on 3.6.0 keep
printing while their browser holds its token. Rollback: revert the merge; an installed 3.7.0
bridge works with the previous site. Acceptance: release `print-bridge-v3.7.0` exists with its
checksum, and the Ngong till relinks and prints without uninstalling.

## PRR-406-APPROVAL-STATUS-NOT-ENFORCED, 2026-12-24, open

- Severity medium. Affected: release controls on `main`.
- Fact: [#407](https://github.com/Xmanuel01/seramet-connect/pull/407) (`5baf5f84`) was merged as `f14a17b1` without the
  `owner-approved-production-candidate` status. The owner's approval (comment 8033803411) is valid
  and was verified by `solo-release-approval.mjs`, but the agent session's proxy refused the status
  write (HTTP 403) and the agent's command went on to merge instead of stopping.
- Fact: the merge was possible because branch protection on `main` requires only `validate`,
  `postgres-crm` and `postgres-recovery-fixture`. [SOLO_RELEASE_POLICY.md](SOLO_RELEASE_POLICY.md)
  says the approval status is required too.
- Impact: any PR with green CI can be merged to production without recorded owner approval.
- Next step (owner decision): add the status to the required checks on `main`, or amend the policy.
- Acceptance: a test PR with green CI and no approval status cannot be merged.

## PRR-344-NGONG-MENU-DIRECT-LOAD, 2026-12-15, data operation done / follow-up open

- What: at the owner's explicit request, the Mona Swahili Restaurant, Ngong menu (owner-supplied `mona-swahili-seramet-v3-import.csv`, 343 rows) was inserted directly into the production Supabase project (`menu_catalog_items` + `menu_item_branch_settings`) for tenant `b06dee43…` / branch `97cbad34…`. This was done while the manual item form was broken ([KI-344-MANUAL-ITEM-BLANK-PRICE](KNOWN_ISSUES.md)).
- How: one SQL transaction, guarded to abort if the tenant already had items. Row shapes mirror the import commit in `onboarding-service.ts` (`id = menu-<code>`, minor-unit prices, `onlinePriceMinor` in payload, station ids resolved to the branch's KITCHEN/BAR stations). Every row carries payload `importId = 9a75ecad-d4d9-4569-9400-4e97a3df9d97` and `source = direct-supabase-import:mona-swahili-seramet-v3-import.csv`.
- Verified after commit: 343 items and 343 branch settings; 199 Kitchen, 143 Bar, 1 non-sellable inventory row (Milk); base-price total 41,992,000 minor units and 155 online prices, both matching the CSV.
- Gap: this bypassed the app import pipeline, so there is no `setup_import_jobs`/staged rows, setup audit event or station alias row for this load. The CSV has duplicate names under different codes (for example Naan 00103/00244/00040, Coconut Rice 00105/00245) and several items filed in an unexpected category (for example Paloma (Happy Hour) under Mocktails, Cosmopolitan under Happy Hour without the suffix). These were loaded exactly as supplied.
- Rollback: `DELETE FROM menu_item_branch_settings WHERE tenant_id='b06dee43-522e-48d4-b1f3-5f6dab2f3dbb' AND payload_json LIKE '%9a75ecad-d4d9-4569-9400-4e97a3df9d97%'`, then the same on `menu_catalog_items`, before any orders reference these items.
- Next step (owner): review the menu in the POS for the Ngong branch and clean up duplicates/categories there. Engineering: decide whether a retroactive audit record is required for direct loads ([#344](https://github.com/Xmanuel01/seramet-connect/issues/344)).

## PRR-398-FULL-DAY-EOD, 2026-12-21, certified in test, deployment and live acceptance open

- **Owner and issue:** Xmanuel01, [#398](https://github.com/Xmanuel01/seramet-connect/issues/398). Evidence is in [FULL_DAY_EOD_CERTIFICATION_2026-12-21.md](FULL_DAY_EOD_CERTIFICATION_2026-12-21.md).
- **Certified in test:** a 169-order day with VAT, three tenders, a Glovo channel, cancellations, voids, splits, merges, refunds, safe drops and a shift change closes on the SQLite and compiled PostgreSQL schemas with zero variance, and the figures match an independent ledger. No synthetic transactions were made on production.
- **Blocker on `47967d91` (production):** a served delivery-app order blocks the close (KI-398-APP-ORDER-BLOCKS-CLOSE). Ngong `ORD-00001` (Glovo, 2026-12-15) is live in that state. Ngong's 15 Dec day also has the unpaid `ORD-00003`. 17 Dec has unbilled `ORD-00004` and `ORD-00006` and a held `ORD-00007`. Staff must finish or cancel these before those days can close.
- **Gate:** exact-candidate CI, then owner promotion under the existing release controls. No schema change, so rollback is redeploying the previous Worker version.
- **Post-deploy acceptance:**
  1. A manager marks `ORD-00001` served.
  2. The 15 Dec close readiness shows no `OPEN_ORDER` for it.
  3. After the remaining orders are settled or cancelled, the day closes and the emailed PDF shows "Owed by delivery apps".
- **Not certified:**
  - Browser screens and printers.
  - Live M-Pesa, card or Glovo provider traffic.
  - Multi-branch days.
  - Non-cash refunds, which are blocked: KI-398-NONCASH-REFUND-BLOCKED.

## PRR-401-GATE-REMOVED, 2026-12-22, owner change to `main` protection

- **What changed:** on 2026-12-22 the owner removed the required `owner-approved-production-candidate` status from `main` branch protection in GitHub settings, from a phone, to merge reviewed PRs without a laptop. Still required: `validate`, `postgres-crm` and `postgres-recovery-fixture`, branches up to date, conversation resolution, and no admin bypass.
- **Why:** this cloud session cannot write commit statuses (the GitHub proxy refuses it), and the approval comment this session posts gains an automatic footer that the approval script rejects (`INVALID_APPROVAL_JSON`). So the documented per-commit approval could not be completed without the owner's own machine.
- **Effect:** `docs/SOLO_RELEASE_POLICY.md` no longer matches `main`'s settings. Any merge into `main` now promotes to production once the three test checks pass, with no explicit per-commit owner approval.
- **Next step (owner decision):** restore the check (Settings > Branches > `main` > required status checks, add `owner-approved-production-candidate`), or amend the policy to match. Then update this entry.
- **PRs merged while removed:** listed in issue [#401](https://github.com/Xmanuel01/seramet-connect/issues/401).

## PRR-454-COMMAND-INDEXES, 2026-12-29, applied

- `migrations/optional/command_record_indexes.sql` adds five indexes to `authoritative_records` ([#454](https://github.com/Xmanuel01/seramet-connect/pull/454)). No data change, and no schema version: `assertCurrentSchema` and branch PCs with an older installer are unaffected.
- **Order:** any time, before or after the code. The code gives the same results without them; payments get slower with a long history.
- **Apply:** with the owner's approval. `npm run migrate:postgres` runs the file after the numbered migrations; every statement is `IF NOT EXISTS`. Creating an index holds writes to the table for that moment: 762 transaction records on 2026-12-29.
- **Rollback:** `DROP INDEX` for the five names. Nothing else depends on them.
- **Applied:** 2026-12-29 11:22 UTC with the owner's approval, through the Supabase connector (its ledger name `command_record_indexes`), after the code (`79279638`) went live at 11:21 UTC. All five are listed and valid; schema version still 51. Previous code: `b0c1f473`. Open: a sale on the new version.
- **Acceptance:** all five are listed for `authoritative_records` in `pg_indexes`, and a sale works.

## PRR-477-SCHEMA-52, 2026-12-31, deployed, acceptance open

- **Live since 2026-12-31 16:53 EAT** ([#478](https://github.com/Xmanuel01/seramet-connect/pull/478), owner approved `7733967f`, merged as `8c260490`). Tables and permission applied before the merge; the version-52 row at 13:53:12 UTC, about 19 seconds after the new build started. The operational endpoint reports that build and schema 52 with no issues. Open: the first real count and sale. Previous code: `331ca225`, schema 51.

- Migration `0052_item_counts.sql` ([#477](https://github.com/Xmanuel01/seramet-connect/issues/477)): four new empty tables, one permission (`kitchen.portions.record`) for roles holding `kitchen.operate` or `inventory.adjust`, and `CURRENT_SCHEMA_VERSION` 52. No existing table or row changes.
- **Order:** the API answers 503 unless the database version equals the code's version (`assertCurrentSchema`). To keep that to seconds: with the owner's approval, apply everything except the final `schema_migrations` insert first (the old code ignores it), merge, and insert the version-52 row as soon as the new build is the live one. Do it at a quiet time; tills keep unsent orders while the server does not answer.
- **Rollback:** delete the version-52 row and redeploy the previous Worker version. The new tables can stay; the old code never reads them.
- **Acceptance:** `/portions` and the Drinks & goods tab of `/inventory-items` open, a count of a real item goes down with the next real sale, and the ready endpoint reports schema 52. No synthetic sale on production.

## PRR-402-SCHEMA-51, 2026-12-23, deployment open

- Migration `0051_cash_payout_approve.sql` (data only: one permission row, plus grants for roles holding `reconciliation.approve`) and `CURRENT_SCHEMA_VERSION` 51 ([#402](https://github.com/Xmanuel01/seramet-connect/issues/402)).
- **Order:** the API refuses to start unless the database schema equals the code's version (`assertCurrentSchema`). Apply 51 in the same release step as the code, as for earlier versions. Until 51 is applied, nobody can approve pay-outs, because no role holds the new permission.
- **Rollback:** the migration only adds rows. Code at schema 50 would refuse a database at 51, so roll back code and schema together under the existing runbook. Deleting the `cash.payout.approve` rows and the version-51 row restores 50.
- **Acceptance:** after release, a Supervisor or Manager role shows "Approve till pay-outs" ticked in Roles, and approves a pay-out at the till.

## PRR-401-TILL-CASH-CONTROLS, 2026-12-22, built and tested, deployment open

- **Owner and issue:** Xmanuel01, [#401](https://github.com/Xmanuel01/seramet-connect/issues/401), in PR [#399](https://github.com/Xmanuel01/seramet-connect/pull/399).
- **Behaviour change on deploy:** a branch with no pay-out limit set holds every cash paid out and petty cash recorded by someone who is not a supervisor, until a supervisor approves it. Safe drops and cash in are unaffected. Owners can set a limit in Period Close > Branch closing settings > Cash at the tills. Tell branch managers before deployment.
- **Blind count:** on by default. Cashiers stop seeing an open drawer's expected cash in the till, Payment Control and the closing panel. Supervisors and anyone with reconciliation view still see it.
- **Start of shift:** a till user who can open a drawer, at a branch with no open drawer for them, is asked to count the float when the till opens. "Not now" lasts for the browser session.
- **No schema change:** pay-out requests are stored as `payments:cashRequests` authoritative records. Rollback is redeploying the previous Worker version. Requests left `PENDING` are ignored by the old version, but they also stop that drawer's close on the new one, so approve, reject or cancel them before a rollback.
- **Gate:** exact-candidate CI, then owner promotion under the existing release controls. No synthetic transactions on production.
- **Post-deploy acceptance:**
  1. The owner adds "Cash adjust" to existing Cashier and Supervisor roles (KI-401-CASHIER-NO-CASH-ADJUST).
  2. A cashier starts a shift with the float count.
  3. They make a real safe drop, then a pay-out approved by a supervisor's PIN.
  4. They end the shift blind. The supervisor sees the expected cash and the difference.
- **Not certified:** supervisor PIN on hub-routed tills (KI-401-HUB-SUPERVISOR-PIN), printed receipts for pay-outs.

## Earlier checkpoints

Authoritative coordination: [#289](https://github.com/Xmanuel01/seramet-connect/issues/289). Existing [deployment guide](PRODUCTION_DEPLOYMENT_GUIDE.md), [architecture](PRODUCTION_ARCHITECTURE.md) and [readiness audit](PRODUCTION_READINESS_AUDIT.md) remain historical/reference documents; their schema-16 claims are not current verification.

- Marketplace redesign [#280](https://github.com/Xmanuel01/seramet-connect/pull/280) merged 2026-11-30 at 7d21ab11108975296760f91c0e1a3e4afc9344ed. Historical Cloudflare success on 9e51cc40 is not current live identity. Main baseline 88223c7a549339a43bdb9efb39f16d35da77596b is 21 commits ahead of merge. Do not redeploy the old commit as a rollback or assume main is marketplace-only.
- Stabilisation [#290](https://github.com/Xmanuel01/seramet-connect/pull/290) retargeted to main and marked ready. Six passing workflows for c72947e767ad89f80851e12f50cf5d96321a64a8 do not address subsequent review findings (KI-001). Revalidate every revised SHA.
- Live build matches baseline; [Cloudflare evidence](PRP_CLOUDFLARE_EVIDENCE.md) and [database evidence](PRP_DATABASE_EVIDENCE.md) confirm deployment and schema 39. [Encrypted recovery](PRP_RECOVERY_EVIDENCE.md) verified public data only. Staging waived/deferred by owner for pilot, not passed.
- Owner authorized marketplace corrections and protected merge; this does not waive exact-commit promotion approval. [Pilot matrix](PRP_PILOT_MATRIX.md) records the NO-GO decision.
- Branch `hardening/production-audit-20261213` (PR #299) raises the source schema to 40 (migration 0040, foreign-key indexes); production health will report a stale schema until 0040 is applied with owner approval. Held PR #285 also uses migration number 0040: whichever merges second must renumber.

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

Update: after owner sign-in, Cloudflare and both live health probes match main at
`88223c7a549339a43bdb9efb39f16d35da77596b`. This includes #280, not the new HC
corrections. The following earlier observations are superseded for infrastructure
access and identity. Required: green isolated correction PR, review resolution,
exact owner approval, current rollback compatibility, post-merge Worker identity
and authenticated read-only marketplace smoke. No synthetic live orders.

The [read-only runtime check](https://github.com/Xmanuel01/seramet-connect/actions/runs/49093881979)
passed on 88223c7a. [#295](https://github.com/Xmanuel01/seramet-connect/pull/295) revision
f93b43b27f733db632f0b65887419d813b8d48f6 incorporates the current #290 candidate,
not a production release SHA. [Finance 16/17](https://github.com/Xmanuel01/seramet-connect/actions/runs/49095287177)
and [menu PostgreSQL](https://github.com/Xmanuel01/seramet-connect/actions/runs/49095287257)
passed. Revalidate on main after #290 and #291, including changes to API clients
requiring marketplace action keys. Do not use a preview build as proof of promotion.

Latest #295 review head at this checkpoint: 07d47a31cefdd5f583d217546d03c1e0169311ad.
All seven earlier threads answered and resolved. [Browser regression and scope](https://github.com/Xmanuel01/seramet-connect/blob/07d47a31cefdd5f583d217546d03c1e0169311ad/docs/PRP_MARKETPLACE_REMEDIATION.md).
Fresh workflow IDs (links, not pass claims):
[CI](https://github.com/Xmanuel01/seramet-connect/actions/runs/49095869480),
[contract](https://github.com/Xmanuel01/seramet-connect/actions/runs/49095869439),
[finance](https://github.com/Xmanuel01/seramet-connect/actions/runs/49095869436),
[browser](https://github.com/Xmanuel01/seramet-connect/actions/runs/49095869444),
[POS](https://github.com/Xmanuel01/seramet-connect/actions/runs/49095869432),
[menu](https://github.com/Xmanuel01/seramet-connect/actions/runs/49095869513),
[operational demo](https://github.com/Xmanuel01/seramet-connect/actions/runs/49095869515).
Reconfirm actual conclusions and head before relying on any run.

**2026-12-13 10:11 UTC gate recheck (#289, #290, #291, #295).** All six
workflows passed for #290 at a78e3b10a7c134e7380a6fbfc0ccc1fa0cf00eef,
including [the POS aggregate](https://github.com/Xmanuel01/seramet-connect/actions/runs/49094487274).
All three threads resolved. GitHub still reports BLOCKED: no exact owner comment
or required owner-approved-production-candidate status. Follow
[the protected procedure](SOLO_RELEASE_POLICY.md); main can publish automatically.
Refresh #291 after that merge (validate still failing), then retarget #295 and
validate the resulting head. On #295 at 07d47a31 the seven threads are resolved;
five workflows passed while browser and POS remained in progress at inspection.
Both live health endpoints returned ok=true, schema 39, build
88223c7a549339a43bdb9efb39f16d35da77596b, matching current main, not #295.
No production acceptance of the corrections is possible on this build.

Owner requested merge of documentation PR #291 and marketplace deployment. Inspected head 735690b5b654266fbc8c7aa8f043656900b1df00: [Seramet CI run 49084874208](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208) failed dependency audit, with cross-spawn critical/high and minimatch moderate findings; downstream validation skipped. CRM and recovery fixture jobs passed. The documentation diff is limited to eight Markdown files; the base dependency problem is tracked by KI-001 and separate PR #290. Cloudflare bot [reported success for the PR branch build](https://github.com/Xmanuel01/seramet-connect/pull/291#issuecomment-7668581993) at 08:03 UTC, but current production routing/build, schema and rollback remain unverified. Attempted read-only requests to live/operational/ready endpoints via available web access; retrieval unavailable, not evidence of site downtime. No Cloudflare deployment or workflow dispatch capability available. Impact: cannot certify or intentionally promote the current candidate. Next: review and authorize #290 independently, rerun required checks on the actual release candidate, verify live identity and compatible rollback, then use authorized Cloudflare release path and record deployment evidence. Do not bypass CI or promote the docs branch as a release workaround.

## PRR-AUDIT-2026-12-13 — evidence pending (2026-12-13, high)

Source: external production audit and fact-check (2026-12-13), mapped in [PRODUCTION_AUDIT_RESPONSE_2026-12-13.md](PRODUCTION_AUDIT_RESPONSE_2026-12-13.md). Code and test changes are on branch `hardening/production-audit-20261213` (draft PR). Attempted: read-only checks of the live Supabase project and Cloudflare worker list; no production writes. Blocker: the items below need the owner's accounts. Impact: production cannot be called audit-clean until each has deployed evidence.

- **PRR-AUDIT-MIGRATION-0040** — apply migration 0040 to production after approval; acceptance: health `schemaVersion` 40, `ok: true`.
- **PRR-AUDIT-PROVENANCE** — after deploy, `npm run verify:production` passes and records `workerVersion.id` with the matching `buildId`.
- **PRR-AUDIT-CRON** — confirm the live cron trigger; see TD-009.
- **PRR-AUDIT-BACKUP-SCHEMA** — closed 2026-12-14: on the owner's instruction, schema `backup_test_tenants_20261126` (13 MB, 326 tables, no API-role access, no dependents outside its own TOAST storage) was dropped from production; a read-back shows no `backup_%` schema left.
- **PRR-AUDIT-RESTORE** — record Supabase recovery points/PITR and R2 versioning, then one rehearsal per [PRODUCTION_BACKUP_RESTORE_RUNBOOK.md](PRODUCTION_BACKUP_RESTORE_RUNBOOK.md).
- **PRR-AUDIT-METRICS** — one normal trading week of Cloudflare request, CPU, queue backlog and DLQ figures as a baseline.
- **PRR-AUDIT-AUTH-TOGGLE** — enable leaked-password protection in Supabase Auth.

## PRR-335-uber-contract — blocked (2026-12-15, P0)

Uber Eats must not take live orders until: Uber confirms the order API family/version and scopes approved for the Seramet app (KI-335-uber-order-contract); the webhook HMAC secret is confirmed (KI-335-uber-webhook-secret); and an Uber test store passes webhook → fetch → accept/deny → cancel, modifier menu publish, and fulfilment resolution. Uber's going-live guide also requires a monitored pilot store before expanding. Owner: Xmanuel01. Tracking: [#335](https://github.com/Xmanuel01/seramet-connect/issues/335).

## PRR-312-hyperdrive-budget — mitigation deployed, limit risk remains (2026-12-14, updated 2026-12-15, high)

- **Observed:** Cloudflare email: 75% of the daily Hyperdrive query limit (100,000/day, Workers
  Free plan); queries error once the limit is reached until 00:00 UTC. Production
  `pg_stat_statements` (read-only) ≈ 99k statements/day for 2 restaurants, mostly background
  work. Analysis: [RESOURCE_USAGE.md](RESOURCE_USAGE.md); issue
  [#312](https://github.com/Xmanuel01/seramet-connect/issues/312).
- **Operational impact:** at the limit every database read and write fails (POS, payments,
  queue jobs) for the rest of the UTC day. Usage grows with the number of restaurants.
- **Attempted:** TD-312-config-reload, TD-312-cron-probes and lighter read paths in the PR for
  #312. Not deployed; no production change made.
- **Next step:** owner authorizes deployment of the exact candidate under existing release
  controls; then measure for at least 24 hours with the query in RESOURCE_USAGE.md and record
  the result here.
- **Owner decisions:** upgrade to Workers Paid (removes the hard daily cap) or stay on Free with
  headroom; TD-312-hourly-recalculations and TD-312-summary-dispatch.
- **Acceptance evidence:** daily Hyperdrive queries (Cloudflare metrics) and runtime statements
  per day after deploy, compared with the 2026-12-14 baseline.
- **2026-12-15 update:** PR #313 deployed 05:16 UTC (owner production approval on the PR).
  Sweep change verified live; settings reloads down to ~13% of statements in a quiet window but
  burst on every deploy. Business-hours pace is still ~110k statements/day because logged-in
  traffic grew to ~12–18k requests/day. Evidence and next candidates:
  [RESOURCE_USAGE.md](RESOURCE_USAGE.md#after-deploy-2026-12-15). Open: owner decision on
  Workers Paid; confirm whether staging/older Workers and Hyperdrive configs still send
  queries (account-wide limit).

## PRR-380 Provider acceptance

2026-12-20, high, **NO-GO for live provider operations**. Owner Xmanuel01. [#380](https://github.com/Xmanuel01/seramet-connect/issues/380), [#335](https://github.com/Xmanuel01/seramet-connect/issues/335), [#289](https://github.com/Xmanuel01/seramet-connect/issues/289). Candidate branch `fix/marketplace-mpesa-day-close`, base `2b24ae6c`; no schema or provider setting changes applied. See KI-003, KI-380-payments-and-delivery and HC-380-glovo-payment for observations, impact and code references. Local adapter tests use simulated provider HTTP; local closing uses disposable records. They cannot prove provider acceptance.

1. Uber: confirm the granted app profile before choosing Marketplace > Stores > Manage store > Uber order API. For [Eats POS](https://developer.uber.com/docs/eats/guides/webhooks) test [accept](https://developer.uber.com/docs/eats/references/api/v1/post-eats-order-orderid-acceptposorder), [deny](https://developer.uber.com/docs/eats/references/api/v1/post-eats-order-orderid-denyposorder) and [cancel](https://developer.uber.com/docs/eats/references/api/v1/post-eats-order-orderid-cancel) separately. Do not switch profiles to retry an uncertain action. Confirm signed events, store/branch and item/modifier mappings before a fresh test order. Manager review holds unknown items; it does not bypass mapping or provider deadlines. Do not replay cancelled orders.
2. Glovo: obtain [Partner API](https://qcommerce.developer.glovoapp.com/api-specifications) sandbox access, chain/vendor IDs, credentials and a webhook token through protected setup. Manager portal access is insufficient. Verify vendor and logistics orders, transport-specific updates, cancellations and duplicate callbacks. Verify unsupported rejection on the provider device, never infer provider success.
3. M-Pesa: use a separate non-production test installation and branch, not the live till. Connect sandbox Daraja, set the HTTPS callback base and register notifications. In Settings > Finance create a Digital Wallet method and select its branch STK connection. Verify test approval, cancellation, timeout/status query, delayed receipt, overlapping C2B/STK deliveries in both orders, typed receipt and amount mismatch. Confirm only one collection and allocation per paid invoice. Check Payment Control > M-Pesa and compare provider receipts with the ledger. A positive status without a receipt is not a collection. Investigate uncertain results before sending another request.
4. Reconcile one full branch business date across cutoff: receipts, amounts on bills, carried payments/reasons, failed or unresolved prompts and per-store gross, fees, fulfilled/open orders and outstanding balances. Confirm the saved revision and PDF agree. Require zero unexplained variance and no duplicates before requesting exact-candidate release approval. Do not post test data in production.

## PRR-342-file-scanner — blocked (2026-12-15, high)

- Production file scanning fails with `ENGINE_UNAVAILABLE` since at least 11:58 UTC on
  2026-12-15, so no menu or other file import can complete. Details and evidence:
  [KI-342](KNOWN_ISSUES.md), issue [#342](https://github.com/Xmanuel01/seramet-connect/issues/342).
- Blocker: the ClamAV container logs and the Cloudflare plan were not visible to this session.
- Owner action: check Containers → `seramet-file-scanner-production` logs and whether the
  account is on Workers Paid (Containers are not available on the Free plan).
- Acceptance: one production menu upload reaches `SCANNED_CLEAN` and `STAGED`.

### PRR-289-353-promotion — 2026-12-18

Release owner, high priority, #289 / #353. The earlier 852a5eae release was blocked by GitHub's required owner-approved-production-candidate check. The consolidated branch includes #315 and #354. Do not promote those individually. The release environment lacks an authenticated gh session for the owner verification script. Verify fresh exact-commit tests and review resolution, obtain the exact candidate status using the trusted main script, then verify the protected merge, deployed Worker identity, schema 45 compatibility and recovery evidence. The updated bridge needs physical acceptance. No release claimed.

### PRR-289-print-designer — 2026-12-18

Open, medium priority. Printing QA and release owner, #289. Based on #353 at
91a369db, `src/lib/seramet-print-service.ts` (createJob, line 1072) and
`src/components/app/PrintTemplateDesigner.tsx`. Optional branch rows surround
the standard document. The receipt-payment endpoint stores layouts in existing
branch metadata. No schema change or financial record update is needed.

Expanded local runs passed 229 tests, including thermal widths, API validation,
legacy saves, KOT isolation and PDF pagination. Full local type checking is
inconclusive because the partial checkout lacks unrelated source dependencies.
Local Chromium has no executable. GitHub CI passed on eeba87b4. Browser job
155075238330 timed out waiting for the designer. The incomplete-profile return
at src/routes/seramet-printers.tsx:428 omitted receipt settings. Both paths now
share the panel. Verify the printing-admin scenario on the updated candidate. Before rollout, the operator should
verify a saved template after reload, branch isolation, printed borders and
reference scanning on 58/80 mm hardware, and text fallback. Text devices
print a reference in place of the QR. Reset a document and save to remove
custom rows. Roll back code to the preceding approved build if required.
Keep #353 unchanged and retarget this work to main after that release.

## PRR-358-any-device-pin — ready for owner review, not released (2026-12-18, high)

- PR [#358](https://github.com/Xmanuel01/seramet-connect/pull/358) is integrated in #359 as migration 0046 with `CURRENT_SCHEMA_VERSION` 46.
- Release order: owner approves the exact commit; apply the migration with `npm run migrate:postgres` from a trusted machine; deploy the Worker immediately after. Between the two steps the running Worker reports the schema as ahead and fails its health check.
- Production read on 2026-12-19 confirmed #315 migration checksums at 44/45; never replay these. Only 0046 is pending and requires explicit approval.
- Rollback: redeploying the previous Worker needs the schema at its own expected version; the column change is backward compatible in data, but the exact version check is not. Plan a forward fix rather than a rollback.

## PRR-359-SCHEMA — critical, open (2026-12-19, #289 / #359)

- Owner: release operator. Production Worker `a74be4c491646feaae5d2d2d47eeb2484359e0ca`
  (`src/server/database/schema-version.ts`) expects 43. Deployment
  `bfd9c64e-f922-4b18-b0ac-c3e81a926aab` serves version
  `a09dc834-b553-4796-a4ae-8414a28ddb6a` at 100%. The operational probe
  reports DATABASE_UNAVAILABLE (actual 45); schema-gated operations may be blocked.
- Confirmed via read-only ledger: menu-image-manager-0044-v1 and shared-menu-images-0045-v1;
  pos_sessions.device_id still requires a device. Renumbered only #358 in 577e172b.
  At 04:16 UTC pg_stat_database reported 13 connections, 5,419,292 commits,
  1,740 rollbacks and 0 deadlocks (cumulative, not a throughput comparison).
- Blocked on fresh checks, review resolution, exact production approval and explicit
  migration authorization. Verify recovery coverage before changing production. Apply
  only pending 0046, then promote #359 through protected main. Never downgrade the ledger
  or roll back to the incompatible version. Fix forward with owner oversight.
- Acceptance: match merged build and schema 46, healthy operational and readiness probes,
  staff attendance without a device and sales controls on enrolled tills verified.
  Recheck resource use under comparable workload and validate physical printers separately.
- Run 50297047404: disposable branch snapshot failed with SQLite lock. Added a bounded
  busy timeout to the read-only test connection; require a fresh two-terminal pass.

## PRR-366-MIGRATION-0047 — gate, open (2026-12-19, PR #366)

- Hybrid Phase 2 adds additive migration 0047 (`domain_events`, `sync_devices`,
  `sync_event_failures`, two columns on `tenant_state_read_models`) and `CURRENT_SCHEMA_VERSION` 47. Nothing is merged, deployed or applied.
- Release order: PRR-359-SCHEMA (0046) first; then Phase 1 (`hybrid/01-foundation`) with #365;
  then retarget #366, rerun exact-candidate checks, owner approval, `npm run migrate:postgres`,
  Worker deploy immediately after (exact schema gate). Verification queries and rollback:
  [Phase 2 deployment](hybrid/phase-2/DEPLOYMENT_AND_ROLLBACK.md).
- Dormant on release: event capture is off for every restaurant until a `cloud-sync` rollout rule
  and an enrolled installation exist; a commit with capture off runs exactly the same statements.
- Acceptance: schema 47, zero capturing restaurants, zero events and installations after release;
  a normal sale writes no event; Phase 2 resource query recorded before and after a pilot.

## PRR-P5-LAN-INSTALLER — gate, open (2026-12-20, Phase 5 PR)

- Hybrid Phase 5 adds additive migration **0049** (schema 49): wider `hybrid_device_inbox.kind`
  (six remote command kinds), `result_detail_json`, `expires_at`, one index. SQLite rebuilds the
  table; PostgreSQL alters the constraint in place (grants and RLS kept). Merges only after #365,
  Phase 1, #366, #370 and #374; needs the owner's approval to apply like any migration.
- Dormant on release: the branch-network listener is off unless an installation sets
  `lan.enabled`; remote commands reach only enrolled installations (none in production); the
  production guard still refuses local authority.
- Release blockers for any restaurant use: KI-P5-WINDOWS-INSTALLER-UNVERIFIED,
  KI-P5-INSTALLER-UNSIGNED, TD-370-UI-ROUTING, KI-P4-NO-MANAGER-UI.
- Acceptance on release: `/branches/{id}/commands` returns 403 without `devices.activate`; inbox
  rows from 0048 survive the rebuild; full suite passes (KI-P5-PASS9-CLOCK aside).

## PRR-P4-BIDIRECTIONAL-SYNC — gate, open (2026-12-19, Phase 4 PR)

- Hybrid Phase 4 adds additive migration **0048** (schema 48): branch authority and epochs,
  ingestion records, held records, conflicts, payment references, device inbox, reconciliation
  runs, four columns on `sync_devices`. Merges only after #365, Phase 1, #366 and #370.
- Dormant on release: ingestion routes answer 403 if `HYBRID_INGEST_ENABLED="false"` (since 2026-12-28; before, unless `"true"`), and unless the
  tenant policy grants `cloud-ingest`; the writer guard and closing check apply only to
  restaurants with hybrid capture (none in production); tills refuse cloud epochs while
  configured as production.
- Not a pilot gate: Windows certification, POS wiring, manager screens and staging Postgres
  certification of ingestion must close first ([Phase 5 requirements](hybrid/phase-4/PHASE_5_REQUIREMENTS.md)).
- Acceptance on release: ingestion routes return 403 `INGESTION_DISABLED`; `closeBusinessDay` and
  cloud sales unchanged for every existing branch (full suite passes on the branch).
- Production read-only baseline 2026-12-19: schema 46, database 127 MB, no hybrid tables.

## PRR-370-LOCAL-RUNTIME — gate, open (2026-12-19, PR #370)

- Hybrid Phase 3 adds the local runtime (`src/local-runtime/`), four read-only device-authenticated
  snapshot routes and pure moves in `seramet-api.ts`. **No migration**; schema stays 47. Merges only
  after #365, Phase 1 and #366.
- Dormant on release: snapshot routes answer only enrolled installations (none exist); local
  transaction authority is refused for any installation configured as production.
- Not a pilot gate yet: TD-370-UI-ROUTING, TD-370-WINDOWS-CERT and Phase 4 ingestion must close
  first ([Phase 4 requirements](hybrid/phase-3/PHASE_4_REQUIREMENTS.md)).
- Acceptance on release: the four routes return 401 without a device credential; no change in
  commit statements for restaurants without installations (Phase 2 test still passes).

## Hybrid foundation — #356 (2026-12-18)

- **PRR-356-schema** — resolved 2026-12-19 for this branch: the base `a74be4c4` expected schema
  43 while production reported 45. #359 (`ea2630b8`) reconciled main to `CURRENT_SCHEMA_VERSION`
  46, and main was merged into `hybrid/01-foundation` (all 239 Vitest files / 2,351 tests,
  typecheck pass locally). Phase 1 adds no migration. Production promotion still follows
  PRR-359-SCHEMA (pending 0046 and owner approval); nothing here changes that gate.
- **PRR-356-resource** — open measurement follow-up: two read-only SQL samples collected;
  representative 24-hour Cloudflare/Hyperdrive/Workers telemetry and per-order cost comparisons
  must be collected before resource savings are claimed.
- **PRR-356-certification** — dormant feature branch only; existing exact-candidate CI,
  real PostgreSQL, browser/pilot and explicit promotion approval required prior to deployment.
  Production has zero hybrid flags at baseline. No active local capability is implemented in P1.
  See [Phase 1 handoff](hybrid/PHASE_1_FOUNDATION.md).
- **PRR-356-browser** — blocked locally: 34 focused browser cases could not launch Chromium
  (system binary missing; Playwright download denied). Run existing browser workflow on the
  exact candidate before promotion. Local full Vitest 2,249 pass; focused hybrid 12 pass,
  real-auth HTTP 4 pass, offline 15 pass, concurrency 22 pass, typecheck/build/bundle audit
  pass; full lint zero errors and 19 existing warnings.

## PRR-P6-HYBRID-RELEASE — gate, open (2026-12-20, Phase 6 release PR)

- The release PR consolidates hybrid Phases 1–6 into `main` as dormant code: every branch is at
  deployment stage DEVELOPMENT, authority-bearing capabilities and cloud authority leases are
  refused below PILOT, and PILOT needs the owner's named approval
  ([progressive deployment](hybrid/phase-6/PROGRESSIVE_DEPLOYMENT.md)).
- Production is at schema 47 (read-only check 2026-12-20 17:2x UTC: `0047_user_staff_metrics` was
  applied at 09:07 UTC). The hybrid migrations are renumbered to follow it: Phase 2 0047 → **0048**,
  Phase 4 0048 → **0049**, Phase 5 0049 → **0050** (`CURRENT_SCHEMA_VERSION` 50). Entries above
  that name 0047–0049 for the hybrid migrations mean these files. They need an owner-dispatched
  release after a Postgres staging run (TD-P6-STAGING).
- Pilot blockers: KI-P6-HUB-NOT-ON-POS (code done 2026-12-20; real browser and till check open,
  KI-P6-POS-HUB-BROWSER), KI-P5-WINDOWS-INSTALLER-UNVERIFIED (on-site till drill).
- Verdict: [not ready for production activation](hybrid/phase-6/READINESS_VERDICT.md).

### PR-367 — Mobile delivery verification

Status: open; [#367](https://github.com/Xmanuel01/seramet-connect/issues/367), 2026-12-19, baseline `ea2630b8bc9c4cf584fc305a75c8703d3c9196e7`. The PR #368 head `6cf4c17a983e14c95479dc421562e0dd28289a94` was reconstructed for application source, scripts, tests, migrations, and public/printing assets via Git blob hashes. The expanded mobile acceptance suite seeded the disposable database and started the local app, but Playwright could not launch Chromium because `/usr/lib/chromium/chromium` is missing in this executor. Full CI and real-device acceptance remain required; see [mobile coverage](mobile-experience.md). Do not merge or deploy until the exact candidate passes existing protection gates and representative mobile/desktop, POS, invitation and printing checks. APK signing, website artifact publishing and physical device installation have not been certified; no APK download link is exposed. Owner: mobile workstream; evidence required: exact head CI, screenshots/device install and invitation checks, signed artifact checksum, rollback instructions.

- Follow-up: exact head `890b8288` [browser run 50474101136](https://github.com/Xmanuel01/seramet-connect/actions/runs/50474101136) found four 320px overflows (104/108 static/dynamic application addresses passed; 80 tests passed, one failed, one skipped); see KI-367-NARROW. [Certification contract 50474101091](https://github.com/Xmanuel01/seramet-connect/actions/runs/50474101091) rejected branch freshness; merged upstream menu-image and POS changes from main `c344527c` into the isolated mobile candidate, retaining responsive tables. Rerun both gates on the new head; no production promotion. Browser log also contains disposable worker foreign-key errors; investigate separately before release (KI-367-WORKER-FIXTURE).

- Android packaging follow-up: all seven workflows succeeded at `130ba8128fdcf4f181ce920a38bbb32102f9f61c`. Added Android TWA source and protected APK build/signing workflow. Permanent key provisioning is owner-controlled; Limrun CLI could not authenticate and this executor has no Android SDK. Remote GitHub packaging and exact signed artifact verification are required. No signed download or domain association is published; see [Android release runbook](android-release.md). Physical install, invitation and production promotion remain open.

- Android CI remediation: initial runs 50536665188 and 50536762922 failed before compilation (missing SDK manager and retired SDK tools package); run 50536875601 reached Gradle and revealed Android Browser Helper 2.8.0 requires API 24. Provision supported SDK tools and use minSdk 24; rerun package/lint without overriding library safety requirements.

- 2026-12-20 worker remediation candidate (KI-367-WORKER-FIXTURE): schema 47 adds only `daily_user_staff_metrics`; schema 46 production remains untouched. Existing `daily_staff_metrics` references legacy employees and is retained without historical edits/backfill. Record exact candidate CI, including real PostgreSQL migration/RLS checks and full browser worker logs, before approving a release. A schema-version change requires separately approved migration and compatible Worker promotion using existing protected workflow, verified backup/restore and a forward-fix/recovery plan; previous Worker schema 46 would reject schema 47, so a simple Worker rollback is not sufficient. Confirm runtime-role access, live readiness/schema/build identity and queue consumer after approved deployment. Do not replay old failed jobs or recalculate past financial periods without separate authorization. The six-phase hybrid architecture remains unchanged; Android signing, physical devices/printer and live invitation acceptance remain open.

### PRR-404-MPESA-CERTIFICATION (blocked)

2026-12-24, [#404](https://github.com/Xmanuel01/seramet-connect/issues/404),
[PR #405](https://github.com/Xmanuel01/seramet-connect/pull/405), base `a3dbce3c`.
Direct merchant M-Pesa candidate; no schema changes. Local mock-HTTP and disposable
tests are not real Safaricom sandbox or production certification. Scope remains sandbox
for new organization operations, history retrieval and exact bank settlement matching.

Required before promotion: confirm official merchant-level entitlements and callback contract;
validate real sandbox registration/pagination, exact collection allocation and settlements,
reversal and payout success/failure/timeout, balance callback and result authentication.
Run protected exact-candidate CI including real PostgreSQL concurrency and independent
merchant/NCBA statement reconciliation. Retain uncertainty and exception queues; do not
send synthetic production payments. Live credentials, explicitly authorized test funds,
approved limits and separately approved production rollout are outstanding. Provider bank
settlement feeds, aggregate charges and scheduled history watermarking are not certified.

Local candidate evidence, 2026-12-24: 174 payment and integration regression tests
passed; two cloud/local hybrid payment-reference scenarios passed (including immutable
source-linked allocation of a provider-confirmed collection); the sandbox full-refund
reversal callback test passed separately. These are simulated-provider and local fixtures,
not externally certified Safaricom results. Final exact-head CI remains required.

## PRR-424 — Thermal logo and heading controls (2026-12-26, verification pending)

Tracking [#424](https://github.com/Xmanuel01/seramet-connect/issues/424), KI-424. Bridge
3.8.0 release published 2026-12-26; installed cashier version and the live site were
not verified. Candidate increments bridge to 3.9.0 for a larger financial restaurant
header in text mode. The new installer must be built, signed/published through the
normal release workflow and checked before the Printers page Update is relied upon.
Logo size/ink are backward-compatible optional metadata in existing
`document_templates`, not a schema migration. Signed print payload still receives
only the prepared 1-bit image, and image-mode document styles are unchanged. No
production writes or prints performed. Rollback: revert the site/bridge release
candidate; older sites ignore the optional logo metadata when printing and the
installed newer bridge accepts the existing signed job shape. Physical output must
be verified with the target printer, paper and driver, not inferred from screenshots
or emulator. Local 51 bridge tests and logo probe passed; full exact-head CI,
permission/persistence tests, browser preview and Windows installer acceptance
required before protected deployment.

Width follow-up (KI-424-TEXT-WIDTH): the 3.9.0 candidate advertises WIDE_TEXT;
45 columns by default on eligible 80mm financial text routes and an adjustable
42–46 per-printer setting. Older bridge feature negotiation retains 42. The receipt,
bill and invoice layouts, test job and duplicate banner use one signed width;
raster or mixed/incompatible fallback routes remain standard. Existing persisted
delivery fingerprints deliberately reject altered re-authorizations; reconcile
uncertain jobs before upgrading or changing width, do not bypass the delivery gate.
Before reverting the site, reset configured 80mm text widths to Automatic and save
(to omit the new key, because the old schema is strict); if a hidden setting was
retained in image mode, switch to text, reset, and restore the image mode before
reverting. Verify original printer configuration before downgrading bridge/site.
52 bridge tests and isolated 15-document probe passed, app CI and physical acceptance
remain pending. Offline/local runtime receipt width remains unchanged.

## PRR-422 — Invoice settlement presentation (2026-12-26, verification pending)

Tracking [#422](https://github.com/Xmanuel01/seramet-connect/issues/422) / KI-422.
Presentation-only candidate from main `5e8c0632ea961edf6ffc9bdd6f1a3dba8bbc9fda`;
no schema, mutation, provider, or financial policy changes. The exact updated
presentation helper passed a local Node assertion probe (nine marketplace scenarios
and seven ordinary statuses). New Vitest cases cover the helper, server-mutation
collection transitions, and rendered status/card markup. Full repository validation
could not run in this workspace because a checkout and installed dependencies were
unavailable (Git TLS certificate-chain failure). Require green exact-head CI and
desktop/mobile browser acceptance on non-production fixture data, including cash due
after partial collection, green receivable after collection, and paid only when
settlement is confirmed. No production deployment or live financial tests authorized.

Owner follow-up: the same candidate also removes only the transient Invoices
Delivery log panel and its local state. Preserve all four invoice delivery actions
and durable server-side audit records. Disposable desktop/phone E2E assertions
are added; exact updated-head CI and browser acceptance remain required.

## PRR-426 — Invoice success banner (2026-12-26, verification pending)

Tracking [#426](https://github.com/Xmanuel01/seramet-connect/issues/426) / KI-426-INVOICE-SUCCESS-NOTICE. UI-only
change: success notices auto-dismiss after four seconds; manual Dismiss remains.
No schema, transaction, payment or receipt prompt changes. Isolated timer probe
passed; full exact-head CI and disposable browser acceptance pending. Revert the
UI commit to roll back. No production deploy authorized.

## PRR-428 — Device-aware financial print proof (2026-12-26, verification pending)

Tracking [#428](https://github.com/Xmanuel01/seramet-connect/issues/428) /
KI-428-DEVICE-PREVIEW. Candidate on main `fc05b1f73526919ba5a96b531ff3c72530c48d9a`.
Invoice, original receipt and financial diagnostic previews use the same authorized
render pipeline and shared ESC/POS encoder without generating a print grant or
mutating payment/fiscal state. The selected printer's logo, width, columns,
font emphasis and renderer are used. Text glyph appearance is an approximation;
raster output uses the encoded pixels. Preview reports legacy/no-bridge and possible
fallback differences. No migrations; optional per-printer headingSize is negotiated
only for eligible text printers with Print Bridge 3.10.0. Existing image font sizing
and offline runtime printing are unchanged. Before rollback, reset heading size to
Automatic and save (older printer schemas are strict); for a hidden value in image
mode temporarily select text, reset, then restore image mode. Reconcile uncertain
print deliveries before changing the profile or installer.

Verification: 53 exact local bridge tests and 26 print API tests passed, covering
ESC/POS, raster, heading commands, server authorization/preview parity, permission
and read-only behavior. Typecheck and targeted ESLint passed on a locally reconstructed
current runtime source tree (base checkout plus SHA-verified current source files;
unrelated changed tests were not overlaid). Updated disposable browser acceptance
requires the drawn device proof; not run locally.
Require exact-head app CI and physical acceptance on 58/80 mm text and image printers:
logo and ink, text width, all heading sizes, long names, receipt and invoice, settings
refresh, native font variation, legacy and disconnected bridge, fallback and no
side effects from a preview. Verify the signed 3.10.0 Windows installer and the
previous bridge compatibility before a protected deployment. No production changes
or deployment authorized in this task.

## PRR-430 — Marketplace invoice operational collection filters (2026-12-26, verification pending)

Tracking [#430](https://github.com/Xmanuel01/seramet-connect/issues/430) /
KI-430-INVOICE-COLLECTION-FILTER. Candidate from `fab89cc68964f3670808379bcb72a80af23dc18a`.
No migrations or financial mutations; the list's Paid group includes marketplace
credit only when no customer collection remains. Pending holds unknown evidence;
some incomplete offline/local records are shown only in All until the server
can classify them. Direct payments, payout reconciliation, reported financial
balances, receipt eligibility, and permissions are not altered. Server
filtering occurs before paging with branch/tenant scope, using current authoritative
record tables and the existing portable JSON extraction function.
Local validation: 25/25 tests across documents-api, app-order-collection, money-flow
and use-document-list; typecheck and targeted ESLint passed. The current runtime
source tree was reconstructed from the previously verified source and the merged
#429 changes, with exact current changed test files; unrelated tests were not
reconstructed. Require exact-head CI and disposable desktop/mobile acceptance for provider-only,
split/partial/full collection, cash-only, missing evidence, direct payments,
history beyond the working set, date/branch and paging. Verify representative
Postgres query plans and latency for long date ranges before production rollout;
SQLite acceptance is not production performance evidence. Roll back the code
commit if necessary (no schema or data rollback). No production deploy authorized.

## PRR-432-REFUNDS-AND-INVOICE-OVERVIEW, 2026-12-26

- **Owner and issue:** Xmanuel01, [#432](https://github.com/Xmanuel01/seramet-connect/issues/432).
- **Candidate:** accept confirmed receipt-linked non-cash collections for refund eligibility without treating bank matching as confirmation. Retain maker-checker approval, source and currency/branch checks, and reversal evidence. Invoice overview separates customer/rider due from unsettled provider receivables, with a Receivables filter; no ledger or schema mutation.
- **Evidence:** refund eligibility, document list classification and aggregation, invoice query cache, and full-day M-Pesa refund/closing regression tests. The new full-day test checks that the cash drawer is unchanged by a non-cash refund.
- **Gate:** exact candidate CI and owner-authorized promotion. No migration. Rollback is redeploying the prior Worker version; no live refund or accounting adjustment was executed.
- **Live acceptance:** verify the reported M-Pesa receipt's confirmed source and remaining refund eligibility (do not pay a test refund in production), compare the day overview with actual customer/rider and provider balances, and check unchanged summary when switching status filters. Browser and live provider reversal unverified.

## PRR-513-UBER-RECEIPT-DETAILS — candidate, not released (2027-01-02)

KI-513-APP-RECEIPT-DETAILS: no migration or new Print Bridge protocol. Exact-candidate
CI and owner approval are required before merge/promotion. The current candidate uses
provider data and the already supported rich QR blocks. Google resolution is disabled
by default and must remain so until the owner approves the exact branch allowlist,
API budget, secure key provisioning and printed-output licensing/retention review.
No real Google lookups or physical devices were used. Rollback: existing protected
deployment rollback; remove the optional allowlist independently to disable lookup.
Acceptance: authorized prepaid and cash-due merchant-delivery test slips, correct
provider totals, scan delivery-start and fallback navigation codes, and compare against
the corresponding original provider receipts on actual 58/80mm devices. Existing
signed print identity may require reconciliation or a deliberate reprint if a retry
returns a different lookup result; do not bypass duplicate-print safeguards.

## PRR-521-BRIDGE-3.13.0 — 2027-01-02, candidate / not deployed

[PR #521](https://github.com/Xmanuel01/seramet-connect/pull/521), KI-521-PRINT-CLAIM-FENCE / KI-521-BRIDGE-DIAGNOSTICS. No database migration: uses existing immutable audit-events primary key and hardware_devices version/last-seen fields. Owner approval for exact candidate required; verify Windows publisher produces `print-bridge-v3.13.0` matching checksum before enabling the update link. Test old bridge compatibility, real Windows spool and TCP output, interrupted release and restart, signed heartbeat when no browser is open, stale/forged/wrong-branch reports and concurrent two-till recovery. Reconcile current-day missed or manually prepared tickets before rollout; supervise the first pilot shift. Set server binding SERAMET_PRINT_AUTO_RECOVERY_DISABLED=true for the initial rollout; ensure old Worker requests/grants have drained (at least their full release window) before clearing it and relying on new claim fences; keep historical unresolved tickets for manager review. Preserve immutable audit and SQLite outbox/fences across rollback, disable automatic recovery with SERAMET_PRINT_AUTO_RECOVERY_DISABLED=true before any downgrade to a server without fencing (downgrade below #521 to remove its sweeper), and never replay unresolved slips to test. Signed liveness is not paper evidence. Rollback to previous site/3.12.0 can continue the existing print protocol but stops signed-report ingestion; retain the outbox and resume reports after forward fix. Exact CI, physical printer, heartbeat and rollout evidence remain open for the revised candidate. Previous `d3629b9d3cbdb4247ef9eb17077fb7c3e819d98d`: all seven workflows succeeded (including [POS real PostgreSQL fence, two pooled connections](https://github.com/Xmanuel01/seramet-connect/actions/runs/53302240607), [standalone bridge transport/build/smoke](https://github.com/Xmanuel01/seramet-connect/actions/runs/53302240532) and [Windows hybrid runtime unsigned installer lifecycle](https://github.com/Xmanuel01/seramet-connect/actions/runs/53302240555); signed runtime job skipped). Windows runtime is not the standalone bridge executable. The former bridge installer smoke paired with a production origin but did not assert signed telemetry; the revised smoke uses a disposable loopback TLS authority, verifies branch/version signature, one consume for repeated submission, the durable refused diagnostic replay after update/restart, and reports the exact built bridge/checksum as a PR artifact. `--source` exercises the same fixture on a non-Windows host; executable test still requires Windows CI. No synthetic requests to production. The new fulfillment guard KI-521-PAID-FULFILLMENT requires exact-head CI and physical verification that ready paid food is not recooked while an unprepared station prints.

## PRR-521-BRIDGE-3.14.0 — 2027-01-02, P1 candidate, unverified on hardware

PR #521 follows f74f9fc. The signed report now requests waiting station tickets from the same branch. Deploy server support before updating bridges. Older servers reject the new signed fields. Use the existing recovery pause for rollout and rollback. Keep queues, audit history and reservation keys intact. No schema change. Update the separate branch runtime for offline changes. The standalone bridge still needs a cloud release. Only the locally authoritative branch runtime can print offline. Existing offline sales/payment restrictions remain in effect.

Software evidence: src/server/printing-api.test.ts exercises branch pull, two reservations, duplicate refusal and settlement after both reports. scripts/smoke-print-bridge-exe.mjs --source exercised signed background pickup, refusal, restart and diagnostic replay. Source smoke cannot certify paper. Release owner should verify Windows CI, release checksum, actual installed versions and the existing 1,000-order interrupted-link run before promotion. Monitor query cost of the 25-second idle polls and 2-second busy interval. A transport acknowledgement cannot detect missing paper.

On the dedicated test branch with a test printer and isolated payments, record build, printer, station and actual slip count:
1. Close POS pages. Submit one mixed kitchen/bar order remotely. Check every item, modifier and quantity at the correct station within a minute. Reopen two tills and verify no extra slips.
2. With offline sales already active, disconnect internet. Print a local order, bill and cash test receipt. Disconnect one printer before submission, restore after several minutes and check the current document prints once. Reconnect and verify one sale and payment.
3. Restart during an interrupted send. Check the existing Printers view for uncertainty and confirm there is no blind resend. Check historical tickets stay quiet. Disable recovery if any unexpected slip appears. Retain redacted job IDs and printer counts for diagnosis.

### PRR-521-BRIDGE-3.14.0 latency follow-up (2027-01-02, P1, source simulation)

Source baseline 728b7b8 had a 20-second threshold and 25-second idle polling. The updated candidate wakes the paired bridge via the branch realtime hub on new pending station obligations. The socket only sends a print hint. All jobs still need signed pickup and reservation. Allow the initiating till a 200 ms head start. The 25-second idle check remains for disconnected sockets. Disabling automatic recovery stops automatic pickup. Deploy server support first, then use the matching PR build. Older 3.14.0 artifacts lack this change.

Reproduce on a disposable host using Node 24:
- Run `node scripts/benchmark-print-latency.mjs`. 1,000 signed submissions, five at a time, local SQLite queue, simulated 60 ms reservation and full TCP receiver. Median 199.2 ms, p95 335.4 ms, p99 381.9 ms, maximum 518.4 ms, zero misses. Set SIMULATED_RELEASE_MS to model a different approval delay.
- Run `SERAMET_PRINT_SPEED=1 npx vitest run --reporter=verbose src/local-runtime/offline-sales.integration.test.ts src/server/printing-api.test.ts -t 'measures offline submission|pulls one branch'`. In separate runs 50 offline POS mutations through the encoded transport stub took at most 257.9 ms. A two-copy server save with simulated wake delay and real local TCP delivery took 625.4 and 648.5 ms. The signed TLS source smoke measured 224.3 ms from wake to reservation request alone.
- The under-one-second target applies to these healthy simulations. Measure the restaurant PC from POS submission to last printed line with actual paper, both cold and warm, plus marketplace and concurrent order traffic. Real WAN, polling fallback, queue pressure, faults and cutter speed can exceed this budget. Physical acceptance and the end-to-end production percentile remain open. No migration. Roll back using the existing pause and preserve queued jobs.
