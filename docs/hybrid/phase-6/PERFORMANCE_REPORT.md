# Performance and cloud resource report

**Measured** = run and recorded here, with the date. **Not measured** is said plainly. No figure
is estimated as if measured, and no production or staging traffic was generated.

## Cloud-only baseline (production, read-only, 20 Dec 2026 06:09 UTC)

Supabase project "Seramet POS" (`qnhqylslyhxjcksuhgyq`), Postgres 17:

| Figure                                                     | Value                                                                                                                                                                                                                               |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database size / schema version                             | 127 MB / 46 (no hybrid tables)                                                                                                                                                                                                      |
| Restaurants / active branches                              | 3 / 3                                                                                                                                                                                                                               |
| Transaction records stored / commits in the last 7 days    | 1,875 / 38                                                                                                                                                                                                                          |
| Statements since `pg_stat_statements` reset on 11 Nov 2026 | 3,914,308 (≈ 100,000 a day)                                                                                                                                                                                                         |
| Top statements by calls                                    | pgbouncer auth 212,308; `BEGIN SERIALIZABLE` 196,757; `COMMIT` 195,141; `pg_is_in_recovery()` 149,273; `DISCARD ALL` 135,550 (1,009 s total, the largest time); configuration revision check 81,614; setup readiness inserts 69,287 |

Most of the database work today is connection overhead and background checks, not sales: 38
commits in a week against ≈ 700,000 statements. Earlier Cloudflare notices (14–15 Dec) reported the
Hyperdrive free-plan daily query limit being reached. **Hybrid mode does not change this
baseline**: these statements come from the cloud application for every restaurant, and a branch
at DEVELOPMENT (all of them) adds nothing. Reducing them is separate work, outside this programme.

## Hybrid (measured in the container, 20 Dec 2026)

Linux x64, 4 vCPU, 15 GiB, Node 22.24; hub and cloud handler in one process on SQLite. Not
Windows, not an 8 GB till, not Supabase or Hyperdrive.

| Measure                                                  | Value                                                                | Source                       |
| -------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------- |
| Hub start-up                                             | 236 ms; 89 MiB RSS                                                   | `bench:hybrid-local-runtime` |
| Idle hub (60 s)                                          | 0.17 % CPU; 83 MiB RSS                                               | same                         |
| Order commit on the hub, 300 orders                      | p50 38.5 ms, p95 71.1 ms (first 100: p95 26.9; last 100: 74.8)       | same                         |
| State read on the hub                                    | p50 15.2 ms, p95 17.8 ms                                             | same                         |
| Hub database growth                                      | 5.7 MB after migration → 9.4 MB after 300 orders (≈ 12 KB per order) | same                         |
| Order from a terminal through the hub                    | p50 25.9 ms, p95 30.8 ms (hub loopback p50 11.4, p95 20.1)           | LAN benchmark                |
| 4 terminals concurrently                                 | 60 orders in 2.4 s (25 orders/s)                                     | LAN benchmark                |
| Cloud requests while the branch trades                   | **0** from all devices                                               | LAN benchmark                |
| Hub sync pass / upload pass                              | 3 requests each                                                      | LAN benchmark                |
| Idle upload pass                                         | 2 requests                                                           | Phase 4                      |
| Cloud work per uploaded command                          | 46.4 statements (cloud-only sale: 37.9)                              | Phase 4                      |
| Requests per uploaded command                            | 0.18 (136 commands in 25 requests; cloud-only: 1 request per action) | Phase 4                      |
| Migration of a branch (29 tables, 263 rows, 106 records) | 42 requests, 88 ms; verification 1 request, 15 ms                    | Phase 6 migration benchmark  |

## Before and after, per branch

| Resource                                 | Cloud-only branch (today)                            | Hybrid branch (measured / derived)                                 |
| ---------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------ |
| Worker requests per POS action           | 1 (plus the screen's reads)                          | 0 while trading; 0.18 per command at upload (measured, in-process) |
| Database statements per sale step        | 37.9                                                 | 46.4 at upload (+22 %) (measured on SQLite, not Postgres CPU)      |
| POS action latency                       | network round trip to the Worker (not measured here) | 25.9 ms p50 through the hub on a LAN (measured, in-process)        |
| Idle background traffic                  | the cloud application's own polling (above)          | hub: adaptive inbound polling + 2-request idle upload pass         |
| Hyperdrive queries, Supabase CPU, egress | baseline above                                       | **not measured** (needs a staging run, TD-P6-STAGING)              |

Conclusion: the hybrid path moves a trading branch's requests off the cloud (measured: zero
during trading) and batches them at upload, at the price of about 22 % more statements per
command when it arrives. Whether that lowers Supabase CPU and Hyperdrive queries in practice is
**not measured**; it must be checked on staging before any claim of savings.

## Inefficiencies looked for in Phase 6 code

- Migration verification is one request; no new polling, timers or scheduled jobs were added.
- Alerts are computed when asked for; nothing is stored or pushed.
- The download waits out rate limits instead of retrying immediately (fewer refused requests).
- Deployment-stage lookups add one indexed `feature_flags` read to the authority grant and rollout
  change only (rare, administrative operations).

## Not measured

Windows hardware, 8 GB tills, Postgres/Supabase/Hyperdrive under hybrid load, network bytes,
Worker CPU time, a real LAN, long-run hub database growth beyond 300 orders, Android and iPhone.
