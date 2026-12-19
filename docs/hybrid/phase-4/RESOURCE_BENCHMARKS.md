# Resource consumption benchmarks

**Measured** means run here and recorded below. **Not measured** is said plainly. No production
or staging traffic was generated and no cloud savings are claimed.

## Environment

Linux cloud container, 4 vCPU, 15 GiB RAM, Node 22.24, in-process: the till (node:sqlite) and the
cloud (the Worker handler on the D1/SQLite test adapter) share one process. **Not** Windows,
**not** an 8 GB restaurant PC, **not** Supabase/Hyperdrive. Three of the four runs below shared
the machine with a full test suite running in the background, so times are pessimistic and noisy.

## Upload of an offline session (test "replays an offline trading session … once")

40 orders (dine-in, takeaway, delivery; some held and released, some cancelled, served marks,
cash settlement, one cash refund requested, approved and paid out) = **136 commands**.

| Run | Trading (local) | Upload total | Per command | Requests | Upload CPU (both sides) | Process RSS | Till DB |
| --- | --------------- | ------------ | ----------- | -------- | ----------------------- | ----------- | ------- |
| 1   | 2,222 ms        | 1,803 ms     | 13.3 ms     | 25       | 1,880 ms                | 188 MiB     | 7.6 MB  |
| 2   | 2,592 ms        | 1,890 ms     | 13.9 ms     | 25       | 1,895 ms                | 192 MiB     | 7.6 MB  |
| 3   | 2,164 ms        | 1,710 ms     | 12.6 ms     | 25       | 1,706 ms                | 200 MiB     | 7.6 MB  |
| 4   | 2,178 ms        | 1,667 ms     | 12.3 ms     | 27*      | 1,665 ms                | 191 MiB     | 7.6 MB  |

Batch size 20 in the test (default 50). *Run 4 also counted the idle pass that follows.
Requests per upload pass include `authority`, `commands` batches, `payment-references`, `inbox`.
RSS is the whole test process (Vitest, both sides), an upper bound for either.

## Cloud work per command (measured, SQLite adapter, statements prepared)

| Path                                                                                            | Statements per command | Requests per command                |
| ----------------------------------------------------------------------------------------------- | ---------------------- | ----------------------------------- |
| Cloud-only today: the cloud runs the same sale itself (test "cloud-only baseline", 31 commands) | **37.9**               | 1 (one HTTP request per POS action) |
| Hybrid: the till's command replayed by ingestion (136 commands)                                 | **46.4**               | 0.18 (25 requests for 136 commands) |

So replay costs about **22 % more database statements per command** than the cloud doing the
same sale (ingestion record, sequence check, authority, dependency and fingerprint bookkeeping),
while **Worker invocations drop by about 5×** because commands arrive in batches. Whether that
nets out cheaper on Supabase/Hyperdrive was **not measured**: statement counts on SQLite are not
Postgres CPU time, and Hyperdrive round-trips depend on batching in the production adapter.

## Idle traffic

An upload pass with nothing to send made **2 requests** (`authority`, `inbox`). The uploader
runs on commit (debounced) and on backoff, not on a fixed fast timer; inbound polling keeps the
Phase 3 adaptive idle backoff. Per-day idle request volume was not measured over wall-clock time.

## Production baseline (read-only, 2026-12-19, Supabase project "Seramet POS")

Database 127 MB; schema version 46 (Phases 1–4 not applied); 76 `mutation_commits` in total, 38
in the last 7 days; no hybrid tables. With this volume, any Phase 4 cost is negligible today;
the figures above matter for a busy branch later. Cloudflare and Hyperdrive usage were not
queried.

## Not measured (Phase 5)

Windows 64-bit till on 8 GB hardware; Supabase CPU, connections, egress and storage growth under
ingestion; Worker CPU time; Hyperdrive queries; network bytes; synchronisation latency on a real
network (the in-process upload time above has no network); long-run till database growth.
