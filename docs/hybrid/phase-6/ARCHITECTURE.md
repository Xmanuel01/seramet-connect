# Hybrid architecture after Phase 6

Summary of the system as built across Phases 1–6. Detailed designs stay in each phase's folder.

```
                      ┌──────────────────────── Cloud (Cloudflare Worker + Supabase Postgres) ─────────────────────────┐
                      │ POS / manager web app  ── /api/seramet/* (unchanged cloud-only path)                            │
 Browser / phone  ───►│ Rollout policy (P1)  Deployment stages (P6)  Event stream + snapshot (P2/P3)                     │
                      │ Ingestion, authority leases, conflicts, reconciliation (P4)  Remote commands (P5)               │
                      │ Migration verification evidence (P6)  Fleet alerts (P6)                                          │
                      └───────────────▲──────────────────────────────────────────────▲───────────────────────────────────┘
                                      │ HTTPS, installation credential                │ HTTPS
                      ┌───────────────┴─────────────── Branch hub (Windows) ──────────┴───────────────┐
                      │ SerametRuntime.exe (Node SEA): SQLite (cloud schema + local tables v4)          │
                      │ shared transaction engine, outbox/upload, inbound sync, authority, printing,     │
                      │ backups, onboarding + migration verification (P6), hub alerts (P6)              │
                      │ loopback API 127.0.0.1:47821   LAN API (TLS, pinned) :47823                      │
                      └───────────────▲───────────────────────────────▲──────────────────────────────────┘
                                      │ pinned TLS                    │
                           Terminals (tills, kitchen/bar screens, supervisor) — relay to the hub
```

## Phase 6 additions

| Component                           | File                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------- |
| Migration evidence (shared)         | `src/hybrid/migration-verification.ts`, `src/server/hybrid-migration-verification.ts` |
| Cloud verification route            | `snapshot/verification` in `src/server/hybrid-sync-api.ts`                            |
| Hub verification, read-only guard   | `src/local-runtime/migration.ts`                                                      |
| Guided onboarding                   | `src/local-runtime/onboarding.ts`, `onboarding-runner.ts`, CLI `onboard`              |
| Readiness gate `MIGRATION_VERIFIED` | `src/local-runtime/readiness.ts`                                                      |
| Deployment stages and gates         | `src/hybrid/progressive-deployment.ts`, `src/server/hybrid-deployment-api.ts`         |
| Alerts                              | `src/hybrid/operational-alerts.ts` (hub diagnostics, cloud monitor)                   |
| Local schema v4                     | `local_onboarding_steps`, `local_migration_verifications`                             |

No cloud migration was added in Phase 6. Retained: SQLite, Supabase, Cloudflare. No new
infrastructure.

## Decisions (ADR-P6)

1. **Verify with digests computed by shared code on both sides**, not with row-by-row transfer:
   one request, bounded work, independent of database collation and formatting.
2. **Read-only migration enforced in code** (`readOnlyCloud`), so "history unchanged" is a
   property of the client, not a promise.
3. **Stages in an existing feature-flag row**, not a new table: no migration, same audit and
   compare-and-set pattern as the Phase 1 rollout policy.
4. **Alerts pulled, not pushed**: zero idle cost; delivery left as TD-P6-ALERT-DELIVERY.
