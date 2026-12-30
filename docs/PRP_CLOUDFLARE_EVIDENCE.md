# PRP Cloudflare Read-Only Evidence

Observation date: 2026-12-13 UTC. Scope: production `seramet-connect`,
`pos.seramet.co.ke`, and the requested Supabase backup-status addendum.

## PRR-289-infrastructure-verification: production R2 blocker

2026-12-13, critical, open. Supersedes the earlier inconclusive R2 read.
Tracking #289/#292, release #290, evidence #294, dependent #291/#295.
Expected: native main build can bind the existing private bucket and publish.
Observed: [build 8230a1c0](https://dash.cloudflare.com/8ee23e839ee7d7c26ae144aeac841c88/workers/services/view/seramet-connect/production/builds/8230a1c0-59f1-4b5a-a673-e177393b44fb)
compiled main 268fb9e431ee99d4f23b14361e03bd3728ea2eb1 but Wrangler failed
at Worker version creation (10:16 UTC, code 10136, seramet-production-objects).
OAuth refresh restored deployment reads; builds API 12004 prevented CLI log access.
The authenticated dashboard showed the deployment error and confirmed that the R2
subscription was removed. The account requires explicit subscription restoration,
with automatic renewal and usage billing. No purchase, new bucket, binding change
or rollback performed. Code at this SHA: src/server/cloudflare-build-config.ts:57,
src/server/environment.ts:243 (OBJECT_STORAGE_REQUIRED). Do not drop this binding.

Active deployment 16e9c8ed-5c1e-41b9-9133-3fa34c8f862c still routes 100% to
df74f490-1837-4036-a966-b9bf586eec73, build 88223c7a549339a43bdb9efb39f16d35da77596b.
Both health probes returned ok, schema 39. This does not prove existing objects
are accessible. Object-dependent operations including file imports are at risk.
No schema or deployment configuration change in #290. Retain the active version
as the pre-release reference; rolling back code cannot restore the subscription.

Dependency: owner billing decision and restoration of the existing subscription.
Verify original private bucket identity, accessibility, retention and recovery
before retrying. Confirm main has not moved and matches the approved tree; if it
has moved, re-evaluate the exact candidate instead of retrying an obsolete build.
Acceptance: native deployment succeeds, traffic and both runtime probes match
expected SHA/schema, authorized read-only smoke and object coverage verified.

## Updated Result After Owner Sign-In

At approximately 08:58 UTC the owner requested a fresh Wrangler login and
completed OAuth. The account identity was verified as
`8ee23e839ee7d7c26ae144aeac841c88`. This supersedes the expired-token blocker
below for resources successfully read; it does not resolve missing WAF/R2 access.
Only GET management calls and an aggregate GraphQL analytics query were used.
No deployment or infrastructure changes were made.

| Authenticated read       | Observed result, 08:58-09:04 UTC                                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Active deployment        | `16e9c8ed-5c1e-41b9-9133-3fa34c8f862c`, version `df74f490-1837-4036-a966-b9bf586eec73`, 100% traffic                                                                                                                                  |
| Version identity         | `SERAMET_BUILD_ID=88223c7a549339a43bdb9efb39f16d35da77596b`, environment production; matches live health                                                                                                                              |
| Domain                   | `pos.seramet.co.ke` -> service `seramet-connect`, environment production, zone `beb68fc0acc28701df1f3de5cfa78f60`                                                                                                                     |
| Previous deployment      | `cb41e98d-516e-49df-9014-bed98e029631`, version `64e1d761-65cc-4761-b9e9-93dd3028c7de`, build `7d21ab11108975296760f91c0e1a3e4afc9344ed`; not yet certified schema-compatible rollback                                                |
| Version runtime bindings | Hyperdrive, production R2, scan/work queue and realtime Durable Object bindings all present in active version resources                                                                                                               |
| Placement                | Active version resource reports targeted `aws:eu-west-1`; general settings endpoint returned an empty placement object, so version resources were inspected directly                                                                  |
| Hyperdrive               | `seramet-production-live-db`, origin limit 15, caching disabled, PostgreSQL port 5432, `mtls.sslmode=verify-full`, configured CA certificate ID present; private origin/user/password not printed                                     |
| Work consumer            | `seramet-connect`, batch 50, max wait 5000ms, retries 5, concurrency 2, live DLQ attached                                                                                                                                             |
| Scanner consumer         | `seramet-file-scanner-production`, batch 1, max wait 1000ms, retries 3, concurrency 1, retry delay 30; scan DLQ attached                                                                                                              |
| Queue point metrics      | Work, work DLQ, scan, scan DLQ each backlog_count=0, backlog_bytes=0, oldest_message_timestamp_ms=0 at 09:02:52-09:02:57 UTC; no messages fetched or acknowledged                                                                     |
| Cron                     | `*/1 * * * *` present; invocation success history not yet proven                                                                                                                                                                      |
| Durable Objects          | Namespace `369a6d05533c4d8397f1daf92553c87e`, class `SerametRealtimeHub`, SQLite enabled                                                                                                                                              |
| Worker alternate origin  | workers.dev enabled; preview URLs disabled; effective authentication/origin parity still requires bounded verification                                                                                                                |
| R2 read                  | Bucket detail API returned code 10042, 'Please enable R2 through the Cloudflare Dashboard', despite the active version binding. Bucket existence, recovery and account capability remain unverified; no enablement/purchase attempted |
| WAF / bot settings       | Both zone rulesets and bot-management reads returned HTTP 403 after login; no policy conclusion or mutation                                                                                                                           |

The active deployment timestamp (2026-11-30 15:34:57 UTC) follows the Git main
merge at 15:32:29 UTC that day. The service modified timestamp on December 13
is not a deployment timestamp. A source diff between the two version SHAs
shows no migration, schema marker, runtime binding or marketplace route change.
Both declare schema 39. The older version predates the delivery/rider UI changes
and is not an equivalent fallback. For a new release, retain the current
100% version as the preferred rollback candidate and check for intervening
deployments and any schema, policy payload or binding incompatibilities first.

Aggregate Workers analytics for the 24 hours ending 2026-12-13T09:02:57.6676307Z
returned 2,687 success-status invocations and one responseStreamDisconnected;
reported errors zero, 12,921 subrequests total. Success-group CPU p50=36,925 and
p99=188,194 in the API's CPU-time units. These are adaptive analytics, not an
HTTP-status breakdown, request wall-time percentiles or a controlled endurance
test. Do not claim the HTTP 5xx or application latency targets from these values.

## PRR-289-infrastructure-verification

Discovered 2026-12-13; high release gate, partially verified. Affected module:
production Worker resources/recovery; source SHA and API evidence above;
tracking #289/#292, evidence branch `codex/prp-execution-20261213`.
Expected: independently matched deployment/build, compatible immutable rollback,
resource health and effective perimeter controls. Attempted: fresh owner login,
management reads, bounded health probes and aggregate analytics. Blockers:
R2 code 10042, WAF/bot HTTP 403, unverified backup/PITR and rollback compatibility,
and missing end-to-end latency/cron/alert evidence.
Impact: cannot certify PRP 0F/8/10 or blindly select the previous version for
rollback. Next: obtain scoped read evidence for the blocked surfaces, correlate
build identity and compare rollback source/schema/DO contracts, then verify
post-release runtime under the existing exact-candidate mechanism. Dependencies:
account permissions, protected release approval and provider/control-plane
evidence; no paid resource activation. Acceptance: the missing evidence passes
and is attached to the exact candidate; infrastructure mutations are separately
scoped and approved. The empty queues are point checks, not consumption proof.

## Initial Observation Before Owner Sign-In

**Partial verification; infrastructure and recovery certification BLOCKED.**

Live operational and readiness endpoints both report build SHA
`88223c7a549339a43bdb9efb39f16d35da77596b`, environment `production`, schema
`39`, database `authoritative`, and queue `available`, with HTTP 200.
This is live application-reported identity, not independently correlated
Cloudflare deployment/version metadata. The active Worker version UUID,
deployment ID, traffic allocation, and prior compatible rollback version remain
unknown. Do not infer them from the latest uploaded version or a successful build.

Only this evidence file was written. No deployment, infrastructure/authentication
change, secret update, approved-SHA change, staging activation, queue message
operation, customer-record inspection, restore, or paid-resource provisioning
was performed. No Wrangler command was run, avoiding automatic OAuth refresh.
The existing OAuth token was used only in memory and was not printed or saved.

## Sources And Timing

- Coordinator checkout at initial inspection: branch
  `codex/prp-execution-20261213`, HEAD
  `8335128e90ad95e56b75eadb00dce61133351dfa`; initially clean.
- Stated main baseline and live application identity:
  `88223c7a549339a43bdb9efb39f16d35da77596b`.
- Source comparison between that baseline and checkout HEAD found no changes in
  `src/server/cloudflare-build-config.ts`, `src/lib/seramet-api.ts`,
  `scripts/verify-production-health.mjs`, or
  `src/server/database/schema-version.ts`.
- Health probes used HTTPS GET, normal TLS validation, no credentials, no
  redirects, and a 15-second timeout. Only sanitized health fields were retained.
- Timestamps below are client request-start UTC. Server Date is separately
  recorded because the observed server clock was approximately six seconds ahead.
- Durations are single client-observed request/body-read samples, not Worker CPU,
  origin latency, percentiles, or an SLO measurement.

| Source                                                         | Client UTC   | Result                                                                                                                                                           |
| -------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET https://pos.seramet.co.ke/api/seramet/health/live`        | 08:39:08.148 | HTTP 200; `ok=true`; 736 ms; server Date 08:39:14 GMT; ray `a693a83b3b8ec889-LIS`                                                                                |
| `GET https://pos.seramet.co.ke/api/seramet/health/operational` | 08:39:25.164 | HTTP 200; `ok=true`; exact SHA above; production/schema 39/database authoritative/queue available; 1107 ms; server Date 08:39:31 GMT; ray `a693a8a5cda841b1-LIS` |
| `GET https://pos.seramet.co.ke/api/seramet/health/ready`       | 08:39:44.811 | HTTP 200; same SHA and fields; `issues=[]`; `queueConsumerVerification=NOT_PERFORMED`; 1091 ms; server Date 08:39:51 GMT; ray `a693a9201a85c19d-LIS`             |

All three responses reported `server: cloudflare` and `cache-control: no-store`.
Operational and readiness source checks database availability/current schema in
production; readiness additionally checks overdue durable work. The returned
`schemaVersion` is a source constant, so it is not independent migration-inventory
proof. No direct SQL verification was repeated. A successful application
database probe does not independently identify the deployed Hyperdrive config.

## Access And Account Blockers

API base: `https://api.cloudflare.com/client/v4`.
Requested account: `8ee23e839ee7d7c26ae144aeac841c88`.

| Source                                                                                       | Client UTC   | Actual response                                                 |
| -------------------------------------------------------------------------------------------- | ------------ | --------------------------------------------------------------- |
| `GET /accounts/8ee23e839ee7d7c26ae144aeac841c88/workers/scripts/seramet-connect/deployments` | 08:37:47.108 | HTTP 401; `success=false`; code `10000`, `Authentication error` |
| `GET /accounts/8ee23e839ee7d7c26ae144aeac841c88`                                             | 08:40:05.799 | HTTP 403; `success=false`; code `9109`, `Invalid access token`  |

The designated Wrangler config exists; its OAuth expiration metadata is
`2026-11-29T08:46:55.327Z`. No refresh/login was attempted. Process environment
contained none of `CLOUDFLARE_API_TOKEN`, `CF_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID`, or `CF_ACCOUNT_ID`. No broader credential search was made.
The supplied account ID matches source references in
`scripts/render-scanner-cloudflare-config.mjs` and
`scripts/staging-object-recovery.mjs`, but live account ownership/access was not
verified by the failed API calls.

Browser discovery returned no browsers; native-app inventory timed out. A second
browser listing also returned an empty list. No authenticated Cloudflare or
Supabase browser session was accessible through the exposed tools. Plugin
discovery for Cloudflare returned no matches. No connection or permission was
changed. Further authenticated resource calls were not attempted with the known
invalid token; unavailable evidence is not an empty-resource result.

## Infrastructure Matrix

The following expected resource settings come from the exact reported build's
source, not a live Cloudflare configuration response.

| Area                           | Observed evidence / expected source configuration                                                                                                     | Remaining proof and exact blocker                                                                                                                                                                 |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker identity                | Health-reported SHA verified at both endpoints                                                                                                        | Deployment/version UUID, deployment time, percentage routing, deployed build annotation and settings unavailable: invalid OAuth token and no browser                                              |
| Domain                         | HTTPS health responses reached `pos.seramet.co.ke` without redirect and with normal certificate verification                                          | Worker custom-domain/zone-route ownership and all alternate domains unknown: account/zone read access unavailable                                                                                 |
| Hyperdrive                     | Source binding `SERAMET_HYPERDRIVE` -> `4538af733065451c94d47beb2028390e`; application DB checks succeed                                              | Live config, origin identity, TLS mode/CA, caching, pool size and connection/error metrics unknown: authenticated config/analytics unavailable                                                    |
| Hyperdrive historical settings | `docs/PRODUCTION_RUNTIME_BINDINGS.md` records `seramet-production-live-db`, `verify-full`, pinned Supabase CA, five connections, caching disabled     | Historical documentation is not current verification; no direct origin connection or diagnostic query executed                                                                                    |
| Work queue / DLQ               | Source `seramet-production-live-work` -> `seramet-production-live-dlq`; batch size 50, batch timeout 5 seconds, max retries 5, max concurrency 2      | Deployed consumer settings, DLQ attachment, backlog/depth, retry counts and consumption unknown: queue API/analytics inaccessible; health explicitly says consumer verification not performed     |
| Scanner queue                  | Source producer `SERAMET_SCAN_QUEUE` -> `seramet-production-file-scan`                                                                                | Scanner consumer/DLQ/retries/backlog not verified; no queue messages read, sent, acknowledged, retried or purged                                                                                  |
| Cron                           | `scripts/render-cloudflare-config.mjs` declares `*/1 * * * *`; native build config inspected above does not declare `triggers`; scheduled hook exists | Actual schedule and successful invocation history unknown: schedules/analytics inaccessible. Neither presence nor absence can be inferred from these different build paths                        |
| R2                             | Source `SERAMET_OBJECTS` -> `seramet-production-objects`; historical doc calls it private                                                             | Live binding, bucket existence/settings, public access, retention and recovery unverified: R2 management API inaccessible; no object reads/listing/writes                                         |
| Durable Objects                | Source `SERAMET_REALTIME_HUB`, class `SerametRealtimeHub`, migration tag `v1-realtime-hub`, SQLite class                                              | Deployed namespace/migration state and aggregate activity/errors unknown: Worker/DO management API and analytics inaccessible; no DO invocation/storage access                                    |
| Errors / latency / CPU         | Three successful bounded public health samples above                                                                                                  | No aggregate request/error rate, p50/p95/p99 duration, CPU or resource-limit evidence; analytics inaccessible. Health samples cannot certify traffic-wide behavior                                |
| WAF                            | These three health requests were allowed through Cloudflare                                                                                           | Zone/account WAF rules, overrides, rate limits, managed rules and aggregate challenge/block/error metrics unknown: authenticated zone/security access unavailable; no attack simulation performed |

Public DNS at 08:40:06 UTC: A records `172.67.163.247`, `104.21.90.254`;
AAAA records `2606:4700:3036::6815:5afe`, `2606:4700:3033::ac43:a3f7`.
CNAME query returned `ENODATA`; this does not establish the underlying Cloudflare
custom-domain/route configuration.

## Proposed Rollback, Not Execution

**No compatible rollback target has been established. Do not execute rollback
from this report.** Retrieve the active deployment and its traffic allocations,
then prior actually deployed version metadata and build SHA. Compare each
candidate against current schema 39, production bindings/secrets references,
Durable Object migration history and current application/data contracts. Require
an available immutable artifact and coordinator approval before choosing one.
Keep domains, current data, queues and production-only resource boundaries intact.

Historical references explicitly excluded from automatic selection:

- `docs/KENYA_PRODUCTION_RELEASE.md` records version
  `71bac930-053b-4f81-9938-5fc2d95587d7` in an older development-runtime context.
- `docs/validation/attendance-refinement-2026-11-06.md` records version
  `e946787e-dedc-4d7d-a38f-bcbd5b6ea259`, build
  `1f22af69918a6a8da1bb66b7e01d0d5e299c71dd`, then schema 31.

Neither record proves current availability, immediate predecessor status or
compatibility with schema 39. A previously healthy deployment is not sufficient.

## Supabase Backup/PITR Addendum

Project `qnhqylslyhxjcksuhgyq`: **managed backups and PITR UNKNOWN**. Dashboard
inspection was blocked by the empty browser inventory; no backup API call was
made. Do not repeat old claims of zero backups or disabled PITR as current facts.
Needed evidence: project identity, actual managed backup inventory/status/latest
successful timestamp/retention, PITR enabled state and recoverable time window.
Inspect only; do not enable a plan/add-on, restore, clone or provision resources.
The documented dashboard location is Database > Backups, but that page was not
accessible in this session. [Supabase backup documentation](https://supabase.com/docs/guides/platform/backups).

Coordinator-reported context, not independently verified here: SQL PostgreSQL
17.11/schema 39 already checked; approved variable updated to `88223c7a`; existing
recovery run `49088142973` dispatched. These were not changed, redispatched or
duplicated. Dispatch does not prove recovery completion, usable backup artifacts,
restore success, or managed PITR coverage. Recovery remains coordinator-owned.

## Read-Only Continuation

Authenticated account access or an exposed existing authenticated browser is
required to complete the blocked control-plane checks; authentication changes
are outside this task. On resumed authorized read access:

1. Read Worker deployments, retain every active version ID/traffic percentage,
   and correlate version/build metadata to the reported SHA. The documented
   build lookup is `GET /accounts/{account_id}/builds/builds?version_ids={ids}`.
   [Deployment API](https://developers.cloudflare.com/api/workers/deployments/),
   [build/version correlation](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/).
2. Read deployed Worker settings, custom domains/zone routes, schedules, queue
   consumers/settings and resource metadata. Read Hyperdrive configs without
   retaining passwords, connection strings or private origin details.
   [Hyperdrive API](https://developers.cloudflare.com/api/hyperdrive/).
3. Read aggregate Workers/Hyperdrive/Queues/security analytics over explicitly
   timestamped windows, including sampling/retention limitations; do not tail
   customer logs or pull queue messages. Workers analytics supports aggregate
   errors and CPU quantiles. [Workers metrics](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/).
4. Independently establish rollback compatibility and inspect Supabase managed
   backup/PITR status. Keep production recovery and approval changes with the
   coordinator. No deployment or recovery execution is authorized by this file.
