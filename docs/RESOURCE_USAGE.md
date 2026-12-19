# Resource usage: Hyperdrive query budget

Written 2026-12-14 for [#312](https://github.com/Xmanuel01/seramet-connect/issues/312), after
Cloudflare reported 75% of the daily Hyperdrive query limit (100,000 queries/day on the Workers
Free plan). Base commit inspected: `1f326aa`.

Every SQL statement the Worker sends through Hyperdrive counts as one query, including the
`BEGIN` and `COMMIT` around each `batch()`. Cutting usage therefore means sending fewer
statements, not smaller ones.

## Where the queries go (verified)

Read-only inspection of production `pg_stat_statements` (Supabase project "Seramet POS", stats
reset 2026-11-11 11:54 UTC, read 2026-12-14 17:49 UTC: ~33 days, ~3.26M statements, ≈ 99k/day
including the pooler's own ~10%). Worker job counts are from `worker_jobs` for the last 24 hours
(older rows are pruned). Two restaurants are active.

| Source                                                                | Evidence                                                                                                       | Share / volume                    |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Configuration reload (`loadTenantConfigurationState`, ~26 statements) | 39,421 reloads; 52,756 revision checks; reloads track job claims 1:1 (2 claims ⇒ 2 reloads in a 2-minute diff) | ~1.0M statements, **~31%**        |
| One-minute cron tick (`scheduleDurableWork`)                          | 47,859 ticks = 1,440/day; ~8 statements each when idle                                                         | ~12k/day, ~12%                    |
| Queue jobs themselves (claim, work, complete, `BEGIN`/`COMMIT`)       | ~830 jobs/day: 9 hourly recalculation types × 24 × 2 restaurants, `DAILY_SUMMARY_DISPATCH` 288/day             | most of the rest                  |
| Management intelligence recalculation                                 | ~60 statements per run, 5,404 runs; 102 runs/day (hourly + one chained from each inventory recalculation)      | ~6k/day                           |
| Authenticated HTTP requests                                           | 30,298 session reads ≈ 900 requests/day                                                                        | small                             |
| SSE real-time fallback                                                | 10,550 event reads ≈ 320/day                                                                                   | small (WebSocket push is working) |

Conclusion: background work for two restaurants, not their users, consumes most of the budget,
and it grows with the number of restaurants, not with their activity.

Why the configuration reload ran on nearly every job: the cached configuration was dropped
after 5 minutes even when the shared revision said nothing had changed (production revisions
last moved on 2026-11-30). Hourly jobs run at least 5 minutes apart and the summary check runs
exactly every 5 minutes, so each job found its copy expired and reloaded it.

## What changed in this PR

| Change                                                                                                                                                                                                          | Statements saved (estimate)                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Configuration cache safety-net lifetime 5 min → 60 min ([authoritative-configuration.ts](../src/server/database/authoritative-configuration.ts)). Every request and job still checks the shared revision first. | Up to ~26 per job, ≈ 20k/day while the Worker instance stays warm. **Hypothesis until measured after deploy.** |
| The six per-minute sweep checks run as one `UNION ALL` statement; if it fails they run one by one with the old per-check fallback ([workers.ts](../src/server/workers.ts) `findTenantsWithSweepWork`).          | 5 per tick = 7,200/day (tested: an idle tick is 3 statements, was 8).                                          |
| `DAILY_SUMMARY_DISPATCH` and the marketplace attention poll read the working set instead of the whole history (`loadLiveState`).                                                                                | 1 per call (no stable-revision read) and far fewer rows transferred.                                           |
| The marketplace attention poll (every 15 s, in every screen for staff who manage marketplace orders) no longer polls from hidden tabs; it catches up when the tab is shown, like the other pollers.             | ~5 per skipped poll; depends on how many hidden tabs are left open.                                            |

Combined expected reduction: roughly a third or more of current usage. The exact figure must
come from the post-deploy measurement below, not from this estimate.

## Out-of-band configuration changes

With the longer lifetime, a configuration change made **outside the API** (direct SQL in the
Supabase console, a migration that edits rows) can take up to an hour to reach a running
Worker instance, instead of 5 minutes. Changes made through Seramet are unaffected: they bump
`configuration_revisions` and every server reloads on its next request.

After a direct SQL change to configuration tables (tenants, branches, stations, roles, users,
print routes, document templates and the other tables loaded by
`loadTenantConfigurationState`), bump the revision so it takes effect at once:

```sql
-- One restaurant:
UPDATE configuration_revisions SET revision = revision + 1, updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE scope = 'tenant:<tenant id>';
-- Every restaurant:
UPDATE configuration_revisions SET revision = revision + 1, updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE scope = 'platform';
```

## How to measure after deploy

`pg_stat_statements` is cumulative; compare two reads taken some hours apart (read-only):

```sql
SELECT now(),
  (SELECT sum(calls) FROM pg_stat_statements s JOIN pg_roles r ON r.oid = s.userid
    WHERE r.rolname = 'seramet_runtime') AS runtime_statements,
  (SELECT calls FROM pg_stat_statements
    WHERE query LIKE 'SELECT * FROM service_areas WHERE tenant_id=%') AS configuration_reloads,
  (SELECT calls FROM pg_stat_statements
    WHERE query LIKE 'SELECT status,result_json FROM worker_jobs%') AS job_claims;
```

Pre-deploy baseline (2026-12-14 17:50:56 UTC): `runtime_statements` 2,949,625,
`configuration_reloads` 39,423, `job_claims` 41,773. Healthy after deploy: reloads grow far
slower than job claims, and runtime statements per day fall accordingly. Cloudflare's own
Hyperdrive metrics for the configuration show the daily query count directly.

## After deploy (2026-12-15)

PR #313 merged and deployed 05:15–05:16 UTC (merge `3928b3f`); PR #337 deployed on top at
09:21. Read-only `pg_stat_statements` samples:

| Window (UTC) | Statements | Pace      | Settings reloads | Logged-in requests | Notes                                |
| ------------ | ---------- | --------- | ---------------- | ------------------ | ------------------------------------ |
| 08:57–09:08  | 971        | ~132k/day | 12               | n/a                | morning traffic                      |
| 09:08–09:19  | 828        | ~110k/day | 4 (≈13%)         | 44                 | fairest post-deploy window           |
| 09:19–09:26  | 2,270      | burst     | 34               | ~160               | includes the 09:21 deploy of PR #337 |

Verified:

- The combined sweep query runs once a minute (`combined_probe` count grew by one per minute
  after 05:16), so the cron change is live.
- Settings reloads fell from about a third of statements to about 13% in a quiet window, but
  they still burst after every deploy and when traffic spikes: each new Worker instance starts
  with an empty in-memory cache.
- User traffic has grown: logged-in requests ran at roughly 12–18k/day this morning against
  ~900/day on the 33-day average. Each costs about 5–6 statements of identity, revision and
  schema checks before any page work, so request volume now drives most usage.
- At business-hours pace the account is still around or above 100,000 statements/day.
- Every statement counts toward the limit, cached or not, including `BEGIN`/`COMMIT`
  ([Cloudflare pricing FAQ](https://developers.cloudflare.com/hyperdrive/platform/pricing/)).
  The limit is per account: the account also has the `seramet-staging` and
  `xmanuel01-seramet-connect` Workers and two more Hyperdrive configs
  (`seramet-staging-db`, and `seramet-production-db` pointing at a database outside the
  "Seramet POS" project). Whether they still send queries was not verified (needs the
  per-config Hyperdrive metrics in the Cloudflare dashboard).

Not verified: the exact daily count Cloudflare enforces (only visible in Cloudflare's Hyperdrive
metrics), and how much of each day falls in busy hours.

2026-12-17: on PostgreSQL a cold-instance reload is now one statement instead of ~21. The
21 configuration reads run as subqueries of one `SELECT`, each returning its rows with
`json_agg` (`loadConfigurationRows` in
[authoritative-configuration.ts](../src/server/database/authoritative-configuration.ts)). If
that statement fails, the reload falls back to the old table-by-table reads. Measured
2026-12-14 17:50Z to 2026-12-17 16:27Z (`pg_stat_statements`, read-only): 4,382 reloads, about
1,500 a day, so roughly 30,000 fewer statements a day out of about 113,000. Test: `authoritative-configuration-postgres.test.ts`.

Next code candidates (not started; each needs its own design and tests):

1. Share the loaded configuration across Worker instances (for example the Workers Cache API
   keyed by restaurant and configuration revision) so a cold instance skips the ~26-statement
   reload. It holds users and roles, so it needs a security review and an architecture
   decision.
2. Cut per-request identity overhead (session, identity facts, configuration revision and the
   per-minute schema check are separate statements).

## 2026-12-18: background work (#360)

Measured in production `pg_stat_statements`, 12:45 to 13:05 UTC with nobody using the app:
about 510 statements in 20 minutes (~37k/day), nearly all from the scheduler and its jobs.
Hyperdrive also counts reads it answers from its cache, so Cloudflare's figure is higher.

| Change                                                                                                          | Saving (estimate)                          |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Job bookkeeping writes on `worker_jobs` use `runStandalone` (one autocommitted statement, no `BEGIN`/`COMMIT`). | ~4 per job, ~5k/day                        |
| Rate-limit check is one `INSERT … RETURNING` statement.                                                         | 3 per rate-limited request                 |
| End-of-day summary check rests 20 h per branch after its summary is queued.                                     | ~480 of 576 jobs/day                       |
| Six hourly recalculations run every 6 h for a restaurant quiet for 24 h.                                        | up to 5 of 6 runs/day per quiet restaurant |

## 2026-12-18: opening the app and order alerts

| Change                                                                                                                                                                                                                                                                                                      | Saving (estimate)                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Opening the app no longer asks `/api/seramet/health/operational` first in production builds ([app-context.tsx](../src/lib/app-context.tsx)); every API request already refuses a missing database or wrong schema, and the probe is read only to explain a server failure. Development builds still ask it. | 2 database queries and one request per app open or reload                                 |
| Marketplace order alerts re-read on a live `transactions` event (one read per burst, 1 s later) and on the app's fallback refresh; the timer is a 1-minute backstop instead of 15 s ([marketplace-attention-watch.ts](../src/hooks/marketplace-attention-watch.ts)).                                        | 3 of 4 polls per open screen of staff who manage marketplace orders, each several queries |

## Open items (owner decisions)

See TD-312-hourly-recalculations, TD-312-summary-dispatch and PRR-312-hyperdrive-budget in the
registers. In short:

1. Hourly recalculations run for every restaurant every hour whether or not anything changed.
   Several have change-event tables (`inventory_recalculation_events`,
   `management_recalculation_events`, `crm_recalculation_events`,
   `setup_recalculation_events`) that could gate them, but some results depend on the clock
   (expiry, lateness, readiness), so skipping them is a behaviour change for the owner to
   approve per job type.
2. The end-of-day summary check runs a job every 5 minutes for a restaurant with recipients,
   though a send is due once a day per branch. Deciding "due" inside the sweep would remove
   ~280 jobs/day per such restaurant.
3. The Free plan's 100,000/day limit is shared by everything in the account; usage scales with
   restaurants and their traffic. Post-deploy samples are still near or above the limit in
   business hours, so upgrading to Workers Paid (no daily query cap) is the only change that
   removes the outage risk outright. That is a billing decision.
4. Confirm whether the staging Worker, the older `xmanuel01-seramet-connect` Worker and the
   unused Hyperdrive configs still send queries, and retire what is not needed.
