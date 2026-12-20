# Architecture index and constraints

Use [existing production architecture](PRODUCTION_ARCHITECTURE.md), [deployment guide](PRODUCTION_DEPLOYMENT_GUIDE.md), [environment variables](PRODUCTION_ENVIRONMENT_VARIABLES.md) and [README](../README.md). Those describe Cloudflare Worker/TanStack/Nitro, Hyperdrive/PostgreSQL, Supabase Auth, durable queue/Cron, R2, provider adapters and local print bridge. PostgreSQL is authoritative; browser storage is not business authority. Current source schema marker: [schema-version.ts](../src/server/database/schema-version.ts) = 39 at the inspected baseline, not a live claim.

Maintain server-verified tenant/branch membership, permissions and device/session trust, provider capability and webhook/idempotency boundaries, immutable accounting and inventory integrity. Persist business settings at appropriate tenant/branch/store scope and reuse existing configuration services. Never commit secret values or live customer data.

For new designs record context, alternatives, decision, consequences, migration/rollback and tests. Link existing runbooks rather than duplicating infrastructure instructions.

2026-12-13: [observed production topology](PRP_CLOUDFLARE_EVIDENCE.md) and
[live database evidence](PRP_DATABASE_EVIDENCE.md) confirm version 39. Public
schema recovery does not restore identities, object bytes or grants. See
[PRR-289-recovery-coverage](PRP_RECOVERY_EVIDENCE.md) for unresolved boundaries.

## Scheduled work (cron trigger)

Decision pending (TD-009, see [SCHEDULED_WORK.md](SCHEDULED_WORK.md)). The production cron trigger
that runs `scheduleDurableWork` is configured in the Cloudflare dashboard, not in
`cloudflareBuildConfig`.

- Option A, keep it dashboard-managed: no code change, but a dashboard edit or a new Worker
  can silently drop it, and source review cannot see it.
- Option B, declare `triggers: { crons: ["*/1 * * * *"] }` in `cloudflareBuildConfig` with a
  test: the schedule is versioned and reviewed, and every deploy re-applies it.

Recommended: Option B, once the owner confirms the live schedule in Cloudflare so the declared
value matches what runs today.

## Hybrid local-first evolution (2026-12-18)

See [Phase 1 architecture decision and implementation handoff](hybrid/PHASE_1_FOUNDATION.md)
(#356). Existing cloud transaction authority and runtime remain unchanged; new rollout control
is deliberately dormant until separately certified adapters are released.

Phase 2 (PR #366, 2026-12-19): transactional domain events derived inside the authoritative
commit, per-restaurant positions on the read-model row, and the cloud sync API for enrolled
installations. See [Phase 2 architecture and ADRs](hybrid/phase-2/ARCHITECTURE.md). Open
boundary question: which non-transaction modules publish events, and how (TD-366-EVENT-COVERAGE).

Phase 3 (PR #370, 2026-12-19): a Node.js local runtime with embedded SQLite runs the same
authoritative commit path (`commitMutation`, `applyServerMutation`, `TransactionEngine`) on the
till, behind a loopback API, with single-authority epochs and fencing, offline PIN sign-in,
local printing and a held outbound queue. The cloud gains only read-only snapshot routes. See
[Phase 3 architecture](hybrid/phase-3/APPLICATION_ARCHITECTURE.md) and
[ADR-001](hybrid/phase-3/ADR-001-LOCAL-RUNTIME.md).
Phase 5 keeps one local database per branch (the hub) and makes other devices thin relays over
pinned TLS rather than giving each till its own authoritative database
([LAN architecture](hybrid/phase-5/LAN_ARCHITECTURE.md)). Open decision: how phones and
browser-only devices join (TD-P5-PHONE-DEVICES).

Phase 4 (2026-12-19, based on #370): the till uploads its commands; the cloud replays each
through `commitMutation` under the till's clock, seeded identifiers and record namespace, and
accepts it only if the business results match the till's. A branch has one writer: the cloud by
default, or one till under a cloud-issued epoch, enforced inside the commit batch. Disputes are
held for audited review; days are reconciled with one shared summary. See
[Phase 4 architecture](hybrid/phase-4/SYNCHRONISATION_ARCHITECTURE.md) and
[ADRs](hybrid/phase-4/ARCHITECTURE_DECISIONS.md).
