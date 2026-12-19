# Seramet hybrid programme — Phase 1 foundation

Tracking: [#356](https://github.com/Xmanuel01/seramet-connect/issues/356). Feature branch:
`hybrid/01-foundation`. Base: main `a74be4c491646feaae5d2d2d47eeb2484359e0ca`,
merge #352, verified on GitHub 2026-12-18. This document is an architecture decision,
implementation record, and release handoff, not permission to deploy.

## ADR: incremental local-first evolution

**Decision:** retain the existing modular application, public URLs, hosted web UI, identity,
database and transaction contracts. Extend the existing Windows printing companion in Phase 2,
then move eligible work in bounded increments (Option B first, Option C target). Do not rewrite
the cloud app, run a second competing POS or create a new cloud service for Phase 1. Use the
strangler pattern behind authenticated, tenant-specific, branch-/device-specific policy with
independent release certification. A restaurant that never enrolls remains cloud-only.

The existing cloud database is the authoritative accepted financial record. An edge journal
will later be authoritative for _locally committed, not yet acknowledged_ commands only under
an explicit branch/authority epoch and bounded offline entitlement. Never permit both cloud
and device to independently settle the same financial operation. A flag is not an entitlement,
a device credential, a write lease or permission to bypass business validation.

### Current architecture and source audit

| Workload                                   | Existing source boundary                                                                                           | Destination / phase                                                           | Authority / constraint                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| POS order/hold/dispatch/invoice/cash       | `src/lib/seramet-api.ts`, `src/server/database/authoritative-transaction-repository.ts`                            | P4–5 durable command path                                                     | server accepts idempotent commands; no duplicate order, invoice or payment                               |
| Web UI/routes and staff PIN/session/branch | `src/routes/`, `src/lib/seramet-auth.ts`, `src/server/pos-auth-service.ts`, `src/server/staff-device-policy.ts`    | browser unchanged; P2 enroll; P4 limited offline credentials                  | cloud identity, explicit branch, revocation/lease rules                                                  |
| Configuration and menu read                | `src/server/database/authoritative-configuration.ts`, `configuration_revisions`, `src/server/configuration-api.ts` | P3 local revisioned projections                                               | cloud configuration authoritative; invalidation; no tenant bleed                                         |
| Printing                                   | `local-print-bridge/`, `src/server/printing-api.ts`, `src/printing/`                                               | P2 existing x64 companion; P5 offline print authority                         | existing print-consume guard unchanged; deduplicate job, distinguish attempted vs confirmed              |
| Cash offline queues                        | `src/offline/offline-store.ts`, `src/offline/replay-coordinator.ts`, `src/server/offline-sync-api.ts`              | P4 durable edge outbox; extend existing replay API                            | supported cash only today; revision and idempotency; no simulated acceptance                             |
| Kitchen, bar, prep, inventory              | `src/server/prep-api.ts`, `inventory-api.ts`, `cookbook-api.ts`, `kitchen-analytics-api.ts`                        | P3 pure read/compute; P5 local route and stock deltas                         | cloud reconciles movements; configured recipes/stations; stock count conflicts review                    |
| Realtime / kitchen display                 | `src/server/realtime-api.ts`                                                                                       | P5 authenticated branch LAN events plus cloud projection                      | sequence/checkpoint, no untrusted LAN peers; no public inbound port                                      |
| Background jobs/calculations               | `src/server/workers.ts`, `src/management/`, `src/intelligence/`                                                    | P3 eliminate idle duplicate jobs first; P4–5 eligible branch pure computation | provider/webhook/financial processing and safety sweeps remain cloud where required                      |
| Remote management/EOD                      | `src/server/management-api.ts`, `daily-closing-api.ts`, `finance-api.ts`, `books-api.ts`                           | P5 cloud dashboards and command orchestration                                 | last sync and stale indicator; EOD requires durable branch checkpoint, all pending transactions resolved |
| Guest and marketplace                      | `src/server/guest-api.ts`, `src/integrations/marketplace/`                                                         | cloud ingress retained; P5 delivery to branch                                 | public webhooks, secrets, acknowledgement and online payment verification stay cloud                     |
| Tax, finance, payments, external systems   | `src/server/finance-api.ts`, `src/server/books-api.ts`, `src/integrations/`                                        | cloud authoritative; P5 only explicitly certified offline operations          | no offline M-Pesa/card/external payment or fiscal acknowledgement fabricated                             |
| Object storage/email/CRM/HQ                | `src/server/object-storage-api.ts`, `src/server/email/`, `crm-api.ts`, `enterprise-api.ts`                         | cloud; P3 cached permitted projections                                        | cloud access control, cross-branch aggregation and remote access                                         |

This is a source-boundary audit rather than a claim every function has already been
certified for offline operation. Existing hardcoded-feature and technical-debt registers remain
authoritative for unrelated issues. No tenant ID, branch name, device ID, tax, currency,
provider or restaurant-specific business policy is embedded in Phase 1 runtime code.

## Cloud resource baseline (read-only)

Previously measured data and methodology: [RESOURCE_USAGE.md](../RESOURCE_USAGE.md).
December 14 historical estimate (two active restaurants): about 99k statements/day including
pooler overhead, configuration reload ~31%, idle sweep ~12k/day, and management recalculation
~6k/day. December 15 after #313: the fair short sample was approximately 110k/day extrapolated,
with settings reloads reduced; this is not a continuous 24-hour rate.

New production read-only samples, 2026-12-18:

| UTC timestamp | Runtime statements cumulative | Configuration reloads cumulative | Job claims cumulative | Active tenants | Hybrid policy rows |
| ------------- | ----------------------------: | -------------------------------: | --------------------: | -------------: | -----------------: |
| 10:55:28.298  |                     3,334,556 |                           44,255 |                46,121 |              3 |                  0 |
| 10:56:49.508  |                     3,334,623 |                           44,255 |                46,124 |              3 |                  0 |

Counter reset unchanged: 2026-11-11 11:54:26 UTC. In 81.21 seconds there were 67 additional
runtime statements, 0 configuration reloads, 3 job claims. This is an observed short-window
delta, **not a daily forecast**. Cloudflare Hyperdrive/Workers dashboard counts, CPU, egress,
storage and 24-hour transaction-normalized figures still need a representative comparison;
no claimed cost reduction from dormant Phase 1. Source: Supabase production aggregate SELECT
only. No data mutation, statistics reset, personal rows, migration or production activation.

Repeat safely before/after each phase using the same business days and load mix:

```sql
SELECT now() AS sampled_at,
  (SELECT count(*) FROM public.tenants WHERE active=1) AS active_tenants,
  (SELECT sum(s.calls) FROM pg_stat_statements s JOIN pg_roles r ON r.oid=s.userid
    WHERE r.rolname='seramet_runtime') AS runtime_statements,
  (SELECT sum(calls) FROM pg_stat_statements
    WHERE query LIKE 'SELECT * FROM service_areas WHERE tenant_id=%') AS configuration_reloads,
  (SELECT sum(calls) FROM pg_stat_statements
    WHERE query LIKE 'SELECT status,result_json FROM worker_jobs%') AS job_claims,
  (SELECT stats_reset FROM pg_stat_statements_info) AS stats_reset;
```

Compare equal 24-hour windows; collect requests, CPU time, errors, Hyperdrive queries, database
CPU/IO/egress, storage, order count and active branch-hours alongside SQL deltas. Compare
queries/order and queries/branch-hour as well as totals. Do not compare counters across reset.
Record freshness/queue depth, p50/p95 POS action and successful acknowledgement latency, and
financial parity. Establish targets after actual baseline; never trade correctness for quotas.

## What Phase 1 implements

- Version 1 rollout contract in `src/hybrid/rollout-contract.ts` with strict validation and
  closed protocol capabilities. Rules stored in existing `feature_flags` under
  `hybrid.rollout.v1`. Missing policy, matching deny or disabled master → disabled.
  Scope order: tenant master first; any applicable explicit denial wins; then require a
  matching allow. Device rules must include branch. Duplicate scopes rejected.
- Status: `GET /api/seramet/hybrid/status`; authenticated current tenant/assigned active branch
  and active trusted device if present. No caller-selected tenant, branch or device.
  `Cache-Control: private, no-store`. The response reports **requested** versus **effective**
  capabilities; Phase 1 always returns cloud mode and effective=false because there is no
  certified edge adapter yet. Older web clients never call this API.
- Admin: `GET|PUT /api/seramet/platform/hybrid/rollout?tenantId=<target>`.
  Requires FULL authentication, no pending credential change, existing platform provisioning
  permission and existing environment platform-admin allowlist. The target tenant and each
  configured branch/device must exist and be active/trusted within it. Tenant setup cannot
  write any reserved hybrid flag. Credentials, tenant scope and authority are never inferred
  from arbitrary browser input. No configuration UI is added until companion operations need it.
- PUT has optimistic expected revision, atomic compare-and-set under the existing transactional
  DB adapter, update and audit in the same transaction; no fallback to a nontransactional
  adapter. Reset disabled state using `enabled:false,rules:[]` even if devices are revoked.
  On conflict/uncertain acknowledgement, GET the current revision/audit before retrying. Never
  blindly overwrite. Invalid persisted data returns 503 on status and GET, and every PUT is refused
  except the disabled reset (`enabled:false,rules:[]`). That reset replaces the unreadable record
  by compare-and-set on its stored raw values (any `expectedRevision`), takes the next revision
  above any readable stored revision, and audits `HYBRID_ROLLOUT_RESET` with the prior raw value
  (first 4 KiB), so switching off never needs a manual database edit. Revision starts at 0 for absence;
  first write creates revision 1. Bounded payload/rule count are platform input safety limits.
- Uses schema that existed at migration 2. **No migration**, no new package, no scheduled jobs,
  no background polling, no UI route changes, no new writes during existing workflows,
  no new cloud billable component. Policy read is only on the explicitly new endpoints.

Example (illustrative IDs, not real credentials or production configuration):

```json
{
  "expectedRevision": 0,
  "enabled": true,
  "rules": [
    {
      "capability": "companion",
      "branchId": "example-branch",
      "deviceId": "example-device",
      "enabled": true
    }
  ],
  "reason": "Approved registered device pilot"
}
```

Do not enable this on production in Phase 1. An allowed record expresses intent only, never
transaction authority. Phase 2+ must introduce certified server-side adapter availability
and explicit mode/authority transitions separately. All flags remain absent in production.

## Version and deployment compatibility

Phase 1 adds no migration and reads only `feature_flags` (migration 0002), so it is compatible
with any schema the running Worker accepts. History: when this branch was cut from `a74be4c4`,
main expected schema 43 while production reported 45 (44 `menu_image_manager`, 45
`shared_menu_images`). That was reconciled on main by #359 (`ea2630b8`, `CURRENT_SCHEMA_VERSION`
46, migration 0046 pending owner-approved application; see PRR-359-SCHEMA). Main was merged into
this branch on 2026-12-19, so the candidate now carries main's schema gate unchanged. Never
downgrade, rewrite history, loosen global schema checking or apply a migration from this branch.
No new compatibility range bypasses current checks.

Use feature branches from latest protected main, small PRs and CI for every increment; rebase or
merge current main into candidate, resolve changes, repeat exact-candidate full gates. The current
phase is isolated; no automatic deployment from this branch. A later approved release may install
dormant compatibility endpoints before companion distribution. For future schema expansion,
deploy additive schema then readers/writers compatible with both versions, backfill with
checkpoints if needed, validate, activate by cohort, and contract only after older clients are
retired. Design explicit minimum/maximum compatible revisions before altering existing exact
schema guard. Never combine destructive migration with first rollout.

Rollback dormant P1 code by usual protected fix-forward or approved known-compatible artifact;
no schema rollback required. Disable recorded requests with the dedicated API, retaining audit.
For later active edge, disable allocation of new local work and drain/reconcile existing committed
commands before switching authority; killing a process or reverting code is not safe rollback
of unacknowledged accounting. Neither cloud nor edge may silently discard a queue.

## Six-phase delivery and authority plan

| Phase                                | Bounded deliverables                                                                                                                             | Release gate                                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 — foundation                       | Source boundaries, metrics, contracts, rollout controls, compatibility, tests                                                                    | all existing production behavior unchanged; no rollout enabled; exact candidate release gates                                                      |
| 2 — companion                        | Extend `local-print-bridge` packaging, signing/versioning, installer/upgrade/uninstall, enrollment, recovery, device health; retain old printing | Windows x64 install over existing bridge, trusted handshake, self-test, rollback without trading disruption                                        |
| 3 — shadow local reads / computation | Revisioned tenant/branch cache, pure computations with shadow parity, fewer idle reads/jobs                                                      | compare output, freshness, load and latency; no duplicate effects or write authority                                                               |
| 4 — durable local engine             | SQLite transactional outbox/commands/receipts, atomic sequence, encrypted secrets, replay, boot recovery and authority epoch                     | forced power loss before/after commit/ack, disk-full, corruption, duplicate/conflict, backup and recovery, no lost acknowledged operation          |
| 5 — hybrid POS and cloud management  | Pilot one branch with bounded offline cash, kitchen routing, stock and remote management/EOD; observe last synced vs pending                     | two branches/devices, LAN/internet/power loss, remote EOD barrier, full-day financial reconciliation, existing marketplace/payment paths unchanged |
| 6 — certification and rollout        | Signed updates, telemetry, support SOP, rollout cohorts + automatic halt, documented restore                                                     | sustained full-day pilot, recovery drill, cross-tenant isolation, metrics, user-approved wider promotion                                           |

The existing bridge README documents an embedded Node x64 installer and SQLite printing ledger,
but startup at Windows sign-in is not proof of unattended restart. Phase 2 must test reboot
before login and installer signature, data preservation and version handshake. Existing
offline store uses IndexedDB; next-sequence read and update are separate calls, so multi-tab/device
atomic enqueue needs a reproduced test and correction before Phase 4. Existing replay endpoint
validates idempotency/revision and cash-specific rules; extend rather than replace it.

Future command envelope must persist stable command ID, tenant/branch/device, local sequence,
protocol/schema version, actor lease, authority epoch, expected entity revision, operation,
canonical payload/hash, and timestamps. Commit local business mutation and outbox in one
SQLite transaction with durable settings; acknowledge UI only after commit. Cloud transaction
persists accepted command and accounting effect together, returns accepted revision/checkpoint;
edge only marks acknowledged after receipt persistence. Retry same identity, explicit conflict
queue, no automatic double posting. Power before commit means no success; after commit means
journal recovery. Hardware/disk destruction requires encrypted off-device backup and restore
testing; no software can promise recovery without intact storage/backups.

Remote manager uses existing cloud login and sees last reconciled cloud data; a live branch
pushes projections/outbox through outbound authenticated requests. If branch internet or power
is unavailable, dashboard marks stale and cannot certify EOD until checkpoint+pending commands
are resolved. Provider webhooks and payments remain cloud and are reconciled on reconnect.
No inbound port forwarding or direct desktop DB credentials. A UPS is recommended but is not
a correctness assumption.

## Gates and next steps

Run `npm run test:hybrid-foundation`, normal typecheck/lint/full Vitest, production build,
bundle audit, offline/concurrency regression and protected existing CI. Unit/API tests cover
default deny, precedence and tenant/device scope, invalid payloads, unauthorized administration,
reserved writes, stale revision, disable, valid noncanonical storage, corrupt storage and
atomic audit failure. Embedded PostgreSQL tests exercise the production adapter and compiled
migration chain. Run real PostgreSQL and browser/pilot certification on exact candidate
before promotion, and confirm no live policy rows are created by this release. No Windows EXE
is expected until Phase 2. See [production readiness register](../PRODUCTION_READINESS.md)
for remaining blockers and evidence.

### Local evidence (2026-12-18)

| Check                                                             | Result                                                                                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Full Vitest at implementation snapshot                            | 230 files / 2,249 tests passed                                                                                                  |
| Final hybrid contract, SQLite API and embedded PostgreSQL adapter | 3 files / 12 tests passed (includes additional PostgreSQL test)                                                                 |
| Real authenticated HTTP router and guided onboarding              | 4 tests passed (includes additional hybrid route test)                                                                          |
| Existing offline regression                                       | 15 passed, 47 filtered by suite                                                                                                 |
| Existing concurrency/idempotency regression                       | 22 passed, 122 filtered by suite                                                                                                |
| TypeScript                                                        | passed                                                                                                                          |
| ESLint                                                            | 0 errors; 19 existing React fast-refresh warnings; targeted hybrid files clean                                                  |
| Vite production build and bundle secret/demo identifier audit     | passed                                                                                                                          |
| Focused browser startup/setup (34 cases)                          | blocked: system Chromium launcher has no executable; Playwright Chromium download rejected by environment; no behavioral result |
| External disposable PostgreSQL / protected GitHub CI              | not yet run on exact remote candidate; required before promotion                                                                |

The full-suite snapshot preceded addition of the dedicated PostgreSQL and real-auth HTTP tests;
both were subsequently run and passed separately. No production deployment or database writes
were performed. Browser failure is environmental, not evidence of app correctness or regression.
