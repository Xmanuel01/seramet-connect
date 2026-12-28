# Progressive deployment and production deployment plan

## Branch deployment stages

Code: `src/hybrid/progressive-deployment.ts`, API `src/server/hybrid-deployment-api.ts`.

Each branch has a stage, stored in the restaurant's feature flags under `hybrid.deployment.v1`
(no new table, no migration). No record means **DEVELOPMENT**: existing restaurants are
unaffected until their branch is deliberately moved.

| #   | Stage                | What it allows                                               | Gate to enter (cloud evidence)                                              | Owner approval |
| --- | -------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------- | -------------- |
| 1   | DEVELOPMENT          | Nothing that moves authority (default)                       | always (switch-off)                                                         | —              |
| 2   | ISOLATED_TESTING     | Same; staging only                                           | refused in production environments                                          | —              |
| 3   | SHADOW               | Hub enrolled, downloads and follows the cloud; sells nothing | an enrolled installation                                                    | —              |
| 4   | PILOT                | Hub may hold the branch's sales; ingestion                   | enrolled installation, no open conflicts, no unverified payment references  | **required**   |
| 5   | RECONCILIATION       | Same                                                         | clean, at least one reconciled day                                          | —              |
| 6   | MONITORED_ACTIVATION | Same                                                         | clean, 7 balanced days (`HYBRID_GATE_RECONCILIATION_DAYS`), none unbalanced | **required**   |
| 7   | EXPANSION            | Same                                                         | as 6                                                                        | **required**   |
| 8   | GENERAL_AVAILABILITY | Same                                                         | clean, another branch already at 6 or later                                 | **required**   |

In production the step after DEVELOPMENT is SHADOW, because ISOLATED_TESTING is refused there.
A branch the owner lists in `HYBRID_OFFLINE_SALES_BRANCHES` reaches PILOT when its manager turns on
offline sales ([trial](OFFLINE_SALES_TRIAL.md)).

Rules: one stage at a time forward; any stage straight back to DEVELOPMENT (or any earlier stage)
at once. Changes are compare-and-set on the record's revision and audited
(`HYBRID_DEPLOYMENT_STAGE_CHANGED`) with the evidence and the approval statement. Only platform
rollout administrators (the existing `SERAMET_PLATFORM_ADMINS` allowlist) can read or change stages.

Enforcement points:

- Rollout policy: enabling `cloud-ingest`, `offline-sales`, `offline-inventory`, `hybrid-eod` or
  `extended-offline-erp` for a branch below PILOT is refused (409). A restaurant-wide rule counts
  for every active branch.
- Cloud authority lease: refused below PILOT (`DEPLOYMENT_STAGE`, 403).
- Shadow processing posts nothing: a hub in SHADOW has authority mode SHADOW and the migration
  verification requires 0 recorded and 0 ingested commands.

## Production deployment plan

Nothing in this list has been done. Each step needs the owner's approval for the exact candidate
under the existing release controls (`docs/PRODUCTION_READINESS.md`).

1. **Review and merge** the release PR into `main` as dormant code. Every branch stays at
   DEVELOPMENT; `HYBRID_INGEST_ENABLED` stays unset.
2. **Apply migrations 0048, 0049, 0050** to production (owner-dispatched release workflow, one
   transaction, backup first). Production is at schema 47 (`0047_user_staff_metrics`, applied 20 Dec 2026 09:07 UTC).
   Rollback: the migrations are additive; the release workflow's restore path applies.
3. **Deploy the Worker.** Verify `GET /api/seramet/hybrid/status` answers `cloud` for every
   branch and the full cloud-only regression passes on the live candidate.
4. **Isolated testing on staging** (`seramet-staging`, currently paused): run the Postgres
   ingestion and verification suites and measure Worker/Hyperdrive/Supabase use (TD-P6-STAGING).
5. **Mona Swahili Westlands — SHADOW.** Install the hub on a Westlands PC, enrol, `onboard`,
   follow the cloud for at least 7 trading days. Watch alerts. No sales on the hub.
6. **PILOT** only after the cashier screens use the hub (R-1), a physical-till drill passes
   (power cut, 24 h and 72 h outage, real printers), and the owner approves in writing.
7. **RECONCILIATION → MONITORED_ACTIVATION** after 7 balanced days, no open conflicts.
8. **Additional branches, then GA**, one at a time.

Rollback at any stage: move the branch to DEVELOPMENT, revoke or hand back authority (the hub
uploads first), and the branch trades in the cloud as today.

## Monitoring during rollout

See [monitoring](MONITORING.md). During SHADOW and PILOT, check the cloud monitor
(`GET /api/seramet/hybrid/sync/v1/monitor`, field `alerts`) at the start and end of each
business day; any CRITICAL alert stops progression and, during PILOT, triggers a move back to
DEVELOPMENT after the hub has uploaded.
