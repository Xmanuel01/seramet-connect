# Architecture index and constraints

Use [existing production architecture](PRODUCTION_ARCHITECTURE.md), [deployment guide](PRODUCTION_DEPLOYMENT_GUIDE.md), [environment variables](PRODUCTION_ENVIRONMENT_VARIABLES.md) and [README](../README.md). Those describe Cloudflare Worker/TanStack/Nitro, Hyperdrive/PostgreSQL, Supabase Auth, durable queue/Cron, R2, provider adapters and local print bridge. PostgreSQL is authoritative; browser storage is not business authority. Current source schema marker: [schema-version.ts](../src/server/database/schema-version.ts) = 39 at the inspected baseline, not a live claim.

Maintain server-verified tenant/branch membership, permissions and device/session trust, provider capability and webhook/idempotency boundaries, immutable accounting and inventory integrity. Persist business settings at appropriate tenant/branch/store scope and reuse existing configuration services. Never commit secret values or live customer data.

For new designs record context, alternatives, decision, consequences, migration/rollback and tests. Link existing runbooks rather than duplicating infrastructure instructions.
