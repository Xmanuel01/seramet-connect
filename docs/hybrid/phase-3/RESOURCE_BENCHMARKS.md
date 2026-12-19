# Resource measurements

Everything here was **measured** on the build machine, or is labelled as derived from code.
Nothing was measured on Windows, on till hardware, or against the live cloud.

## Method

- Machine: Linux x64 container, 4 vCPUs, Node.js v22.24.0. Not a till: absolute numbers on a
  low-end Windows till will differ.
- Subject: the packaged runtime (`.seramet/local-runtime/seramet-runtime.mjs`) started as its
  own process with `run`, against a bootstrapped test branch (2 branches in the tenant, 3 staff,
  a small menu), cloud unreachable (offline).
- Harness: `src/local-runtime/local-runtime-benchmark.integration.test.ts`, run with
  `npm run bench:hybrid-local-runtime`. CPU from `/proc/<pid>/stat` (user + system ticks), RSS
  from `/proc/<pid>/status`, latency measured by the client over loopback HTTP, so it includes
  HTTP, JSON, session check, the write queue and the SQLite commit with `synchronous=FULL`.
- Two runs on 2026-12-19 (17:25 and 17:39 UTC, the second at commit `c5a79de`).

## Results

| Measure                                            | Run 1          | Run 2 (`c5a79de`) | Directive target         | Met?                 |
| -------------------------------------------------- | -------------- | ----------------- | ------------------------ | -------------------- |
| Start-up to healthy API (incl. migration check)    | 167.5 ms       | 169.9 ms          | -                        | -                    |
| RSS after start                                    | 84.8 MiB       | 84.8 MiB          | -                        | -                    |
| Idle CPU, 60 s window, no requests                 | 0.12 %         | 0.12 %            | ≈ ≤1 %                   | Yes, on this machine |
| Idle RSS                                           | 79.8 MiB       | 79.5 MiB          | < 150 MB                 | Yes, on this machine |
| `GET health` p50 / p95 (500 requests)              | 0.95 / 1.67 ms | 0.79 / 1.60 ms    | API p95 < 50 ms          | Yes, on this machine |
| `GET transactions` (full branch state) p50 / p95   | 13.0 / 16.9 ms | 13.0 / 16.7 ms    | API p95 < 50 ms          | Yes, on this machine |
| Order commit p50 / p95 (300 orders, 2 lines each)  | 35.3 / 58.8 ms | 30.9 / 54.7 ms    | transaction p95 < 200 ms | Yes, on this machine |
| Order commit p95, first 100 / last 100             | 26.6 / 64.6 ms | 21.6 / 59.6 ms    | -                        | -                    |
| RSS after 300 orders                               | 176.1 MiB      | 179.5 MiB         | (idle target < 150 MB)   | **No** after a burst |
| Database after bootstrap / after 300 orders (+WAL) | 5.47 / 9.11 MB | 5.47 / 9.11 MB    | -                        | -                    |
| Bundle size                                        | 1,155,279 B    | 1,156,243 B       | -                        | -                    |

Full offline business day (in-process, `local-runtime-business-day.integration.test.ts`, 120
orders, 342 commits including bills, cash settlements, holds, cancellations, 32 retried requests,
3 restarts and 44 recipe stock movements): command p50 30.0 ms, p95 54.3 ms, max 87.8 ms
(commit `52c1506`). The two resource runs above predate the inventory download added in that
commit; they measure orders without recipes.

## Reading

- **Idle use is small**: one Node process, no polling timers faster than the sync backoff, no
  browser engine. The idle CPU includes sync attempts against an unreachable cloud.
- **Commit latency grows with the branch's open working set.** The shared engine loads the
  working state for every command, as it does in the cloud. In the benchmark the 300 orders are
  never closed, the worst case; a real shift closes most orders. The trend (p95 from about 22 ms
  for the first 100 to about 60 ms for the last 100) is the main performance risk for a busy
  branch with many open tickets (TD-PNNN-WORKING-SET).
- **Memory after load exceeds 150 MB** (176–180 MiB RSS after 300 orders). The V8 heap grows with
  the working state and is not returned to the operating system immediately. Not investigated
  further in Phase 3: options are a heap limit (`--max-old-space-size`), smaller working-set
  loads, or periodic process recycling at quiet times (TD-PNNN-MEMORY).
- `synchronous=FULL` was kept: it is the durable setting and its cost is included above.

## Cloud usage and savings

- **Measured**: none. No production installation exists, and Phase 3 made no request to the live
  cloud.
- **Derived from code**:
  - Local commands make **no** cloud request, so a branch trading under local authority sends
    nothing per sale while offline.
  - Bootstrap reads each allowlisted table and the working set once (bounded pages).
  - Steady state is the Phase 2 polling cost per enrolled installation (TD-366-SYNC-BUDGET:
    about 870 statements a day idle, derived, not measured).
  - Phase 3 therefore **adds** a small cloud cost per enrolled installation and **saves
    nothing yet**: savings need Phase 4 (uploads in batches instead of one request per action)
    and a restaurant actually trading locally. No saving is claimed.
- No new paid infrastructure: no Worker, queue, Durable Object, database or service was added.
