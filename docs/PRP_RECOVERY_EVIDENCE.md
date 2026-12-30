# PRP Recovery Evidence

Observation: 2026-12-13 UTC. Tracking: [#289](https://github.com/Xmanuel01/seramet-connect/issues/289),
[#292](https://github.com/Xmanuel01/seramet-connect/issues/292).

## Verified Execution

- Failed historical run: [48964847114](https://github.com/Xmanuel01/seramet-connect/actions/runs/48964847114),
  executing `88223c7a549339a43bdb9efb39f16d35da77596b`; protected approval variable
  still referenced `f6a272cc3276f29bd60c4c35fc0015dd46bfb887`.
- Under the owner's explicit PRP recovery authorization, only the production
  environment variable `SERAMET_PRODUCTION_APPROVED_SHA` was corrected to
  `88223c7a549339a43bdb9efb39f16d35da77596b` at 08:38:21 UTC. No environment
  protection, credential, project identity or branch protection was changed.
  This recovery authorization is not a production deployment approval.
- New [run 49088142973](https://github.com/Xmanuel01/seramet-connect/actions/runs/49088142973)
  passed: owner/revision gate, pinned TLS trust root, dedicated read-only snapshot,
  AES-GCM encryption, artifact upload, independent artifact download, decryption,
  isolated PostgreSQL 17 restoration, table/count/full-record digest comparison,
  schema evidence comparison and cleanup.
- Job window: 08:38:24-08:42:13 UTC (3m49s). Capture step: 08:39:51-08:42:02.
  Restore verification step: 08:42:04-08:42:09. These are CI step timings,
  **not measured restoration of the restaurant's full service or an RTO**.
- Sanitized verification artifact was downloaded and inspected. No plaintext
  production dump or customer records were downloaded to the workstation.

```json
{
  "status": "RESTORE_VERIFIED",
  "environment": "production",
  "projectRef": "qnhqylslyhxjcksuhgyq",
  "commit": "88223c7a549339a43bdb9efb39f16d35da77596b",
  "recoveryPointCreatedAt": "2026-12-13T08:42:01.883Z",
  "dumpSha256": "fe0e4c78030b3ff600bb9e497613f7fe17c9da8cab9e4c2488eeafd579f9cd3d",
  "coverage": "PUBLIC_APPLICATION_SCHEMA_ONLY",
  "tableCount": 328,
  "restorationTarget": "ISOLATED_LOCAL_POSTGRESQL_17",
  "privilegeReconstruction": "SEPARATE_REQUIRED_STEP"
}
```

The artifact's creation timestamp is recorded by the capture implementation; it
does not independently establish the latest recoverable financial commit. The
repeatable-read snapshot began earlier. Encrypted artifacts have 14-day retention;
their continued availability and independent key custody must be checked before use.

## Coverage

| Boundary                           | Actual evidence                                                        | Remaining requirement                                                                              |
| ---------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Public PostgreSQL application data | 328 tables restored; persisted-row digests and schema evidence match   | Repeat on final revision; verify privileges and application recovery                               |
| Supabase Auth and other schemas    | Not included in this logical backup                                    | Verify managed coverage and isolated Auth recovery                                                 |
| R2 objects                         | Not included                                                           | Verified object export/retention and checksum restoration procedure                                |
| Roles, grants, passwords           | Deliberately excluded; inert NOLOGIN policy roles in disposable target | Approved privilege reconstruction and negative authorization tests                                 |
| Application configuration          | Public database configuration included where stored in public tables   | Independently recover Worker bindings, domains, queues, cron and deployment metadata               |
| Secrets and backup key             | Existing protected secrets successfully consumed by workflow           | Independently recoverable key/credential custody; never commit values                              |
| Managed backups/PITR               | UNKNOWN: no accessible authenticated dashboard/API evidence            | Inspect actual inventory, retention, status and recoverable window; do not purchase/enable add-ons |

## PRR-289-recovery-coverage

- Discovered: 2026-12-13. Severity: critical release gate. Status: partial proof,
  full service recovery blocked. Module: disaster recovery. Source:
  `scripts/production-recovery.mjs`, `production-recovery-core.mjs` at the exact SHA
  above; workflow and sanitized artifact linked above. Related PR: evidence PR
  on `codex/prp-execution-20261213`; implementation predates PR #290.
- Observed: public-schema recovery succeeds; other required recovery boundaries
  have no current verification. Expected: all business-day dependencies recover
  within documented objectives with reconciliation and access restrictions intact.
- Attempted: corrected the authorized SHA mismatch, ran existing encrypted
  recovery workflow and inspected its independently retrieved verification;
  attempted authenticated Cloudflare/backup inspection.
- Exact blockers: R2 metadata error 10042 after successful Cloudflare sign-in, no accessible Supabase backup/PITR
  dashboard, no demonstrated independent key/object/Auth recovery or alert delivery.
- Impact: a successful database restore alone cannot guarantee resumed trading,
  login, image/document access, payments or secure operation.
- Next: complete the coverage table using existing resources, reconstruct access
  only in isolation, reconcile external payments, and rehearse full-service recovery.
- Dependencies: authenticated read access and approved recovery custody/operational
  owners. No staging activation, production overwrite or paid infrastructure authorized.
- Acceptance: successful final-candidate isolated service recovery, verified
  key/object/Auth/config coverage, negative authorization tests, financial
  reconciliation, measured recovery time and monitored recovery-point freshness.

## Recovery Objectives

Engineering targets for owner acceptance: acknowledged transaction loss **zero**;
disaster backup RPO **at most 5 minutes**; full-service RTO **at most 60 minutes**.
The backup RPO does not promise zero-loss disaster recovery: meeting both requires
verified durable transaction recovery and provider reconciliation beyond this dump.
These are proposed acceptance targets, not provisioned capabilities or achieved SLOs.
The existing manual workflow has no guaranteed cadence and therefore no bounded RPO.
Do not silently enable paid PITR or assert an RTO from the five-second fixture restore.
Until the owner accepts objectives and coverage demonstrates them, PRP 0E/0F/8/10
remain uncertified.
