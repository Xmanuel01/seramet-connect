# Resource consumption and performance

Everything below is either measured (with method and date) or derived from code (stated as
such). No production load test was run and no production saving is claimed.

## Production baseline (read-only, 2026-12-19 05:51:55 UTC)

Supabase project production, aggregate `SELECT` only; counters since the
`pg_stat_statements` reset of 2026-11-11 11:54:26 UTC.

| Measure                                                      | Value     |
| ------------------------------------------------------------ | --------- |
| Active restaurants                                           | 2         |
| Schema version                                               | 46        |
| Runtime-role statements, cumulative                          | 3,366,281 |
| `INSERT INTO mutation_commits` calls (= commits), cumulative | 150       |
| Mean execution time of that insert                           | 7.35 ms   |
| `mutation_commits` rows / rows in last 7 days                | 76 / 38   |
| Transaction-state records                                    | 171       |
| `realtime_events` total size                                 | 13 MB     |
| Database size                                                | 123 MB    |

Reading: transaction commits are a tiny share of production statements (about 5 a day against
roughly 37,000–110,000 statements a day measured earlier, docs/RESOURCE_USAGE.md); background
work dominates. Phase 2 changes only the commit path and adds the sync API, so its effect on
today's totals is bounded by that share.

## What Phase 2 adds (from code, confirmed by tests)

| Path                              | Capture off (every restaurant today)                                                                                                                                                   | Capture on (restaurant with an installation)                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Transaction commit                | **0** extra statements, 0 extra reads (the existing revision read returns one more column). Test: "adds no database statement per sale while capture is off and exactly one while on". | **+1** statement (one multi-row `INSERT … SELECT` for all events of the commit).                                            |
| Storage                           | 0                                                                                                                                                                                      | One row per changed record, removed by retention.                                                                           |
| Sync request (installation)       | n/a                                                                                                                                                                                    | Authentication 1 + rate limit 1 + page read 1 (skipped when already at head); `last_seen_at` write at most every 5 minutes. |
| Ack / replay / resync             | n/a                                                                                                                                                                                    | One batch each (plus 2 reads for failure reports).                                                                          |
| Retention (hourly, minute 37)     | 1 read per hour (24 a day) across all restaurants                                                                                                                                      | + 1 bounded delete per restaurant holding events, per hour.                                                                 |
| Scheduled jobs, polling, triggers | None added. No Realtime subscription, no per-restaurant schedule, no database trigger on hot tables (the only trigger blocks updates of events).                                       | Same.                                                                                                                       |
| New infrastructure                | None: no Kafka, Redis, RabbitMQ, queue, Durable Object, Worker or paid component.                                                                                                      | Same.                                                                                                                       |

Idle installation polling, derived: with `pollAfterMs` backing off to 5 minutes, an idle
installation makes about 12 requests an hour; each costs 2 statements at head (authentication,
rate limit) plus up to 12 `last_seen_at` writes an hour, about **870 statements a day per idle
installation**. A busy branch pulls more often but each pull returns up to 500 events. Against
the 100,000-query daily Hyperdrive cap seen on the free plan in December, each enrolled
installation should be budgeted, and the pilot should measure it (TD-366-SYNC-BUDGET).

## Measured on the production adapter (2026-12-19)

Method: `PostgresD1Database` (the production adapter, SERIALIZABLE batches) over in-process
PGlite 0.5.8 with all 47 compiled migrations; one restaurant; 5 warm-up commits, then 40
`upsertOrderDraft` commits with capture off, enrollment, then 40 with capture on; three runs.
Counts are exact; times are in-process (no network), so they show CPU and SQL work, not
Hyperdrive latency. Script was run locally and is not part of the repository.

| Measure                                         | Run 1              | Run 2              | Run 3              |
| ----------------------------------------------- | ------------------ | ------------------ | ------------------ |
| Statements per commit, capture off              | 20                 | 20                 | 20                 |
| Statements per commit, capture on               | 21                 | 21                 | 21                 |
| Commit p50 / p95 ms, capture off                | 11.29 / 13.93      | 11.23 / 13.65      | 10.82 / 13.47      |
| Commit p50 / p95 ms, capture on                 | 13.95 / 16.72      | 14.84 / 21.56      | 13.90 / 16.16      |
| Events per order commit                         | 1                  | 1                  | 1                  |
| `domain_events` size for 40 events (heap + key) | 72 KiB             | 72 KiB             | 72 KiB             |
| Pull of 40 events: statements / ms / JSON bytes | 3 / 14.25 / 22,652 | 3 / 12.66 / 22,652 | 3 / 14.14 / 22,652 |

Reading: capture adds one statement and about 3 ms of in-process work per commit (event
derivation, two SHA-256 hashes per changed record, the insert). Over Hyperdrive the extra
statement adds one network round trip inside the existing transaction; that latency was not
measured here. A served event is about 570 bytes of JSON. Table size at 40 rows is dominated by
page allocation, not row size.

Not measured: Worker CPU time in Cloudflare, Hyperdrive query counts with a real installation,
concurrent multi-terminal latency on real PostgreSQL, multi-restaurant load. These require a
staging run with a client (Phase 3) and are listed in [CERTIFICATION.md](CERTIFICATION.md).

## Repeat measurement

Use the Phase 1 baseline query (`docs/hybrid/PHASE_1_FOUNDATION.md`) and add:

```sql
SELECT
  (SELECT count(*) FROM tenant_state_read_models WHERE event_capture = 1) AS capturing_restaurants,
  (SELECT count(*) FROM domain_events) AS retained_events,
  (SELECT count(*) FROM sync_devices WHERE status = 'ACTIVE') AS active_installations,
  (SELECT sum(calls) FROM pg_stat_statements WHERE query LIKE 'INSERT INTO domain_events%') AS event_inserts,
  (SELECT sum(calls) FROM pg_stat_statements WHERE query LIKE '%FROM sync_devices d%') AS sync_authentications,
  (SELECT pg_size_pretty(pg_total_relation_size('domain_events'))) AS event_storage;
```
