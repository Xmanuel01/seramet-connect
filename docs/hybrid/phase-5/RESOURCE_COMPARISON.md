# Resource consumption: measured and derived

Measured 2026-12-20 in the build container (Linux x64, Node 22.24, loopback networking, the full
test suite running in parallel). Not a restaurant LAN and not a Windows till. Raw results:
`SERAMET_LAN_BENCHMARK=<file> vitest run src/local-runtime/local-runtime-lan-benchmark.integration.test.ts`.

## Measured

| Measure                                                               | Result                                               |
| --------------------------------------------------------------------- | ---------------------------------------------------- |
| Order (send to kitchen) on the hub's own screen, 60 sequential        | p50 13 ms, p95 24.9 ms                               |
| Same order from a terminal through the hub (TLS relay), 60 sequential | p50 22.3 ms, p95 30.2 ms (≈ +9 ms)                   |
| 4 terminals × 15 orders at once                                       | 60 orders in 2.2 s (27 orders/s), all unique numbers |
| Cloud requests made while 4 terminals and the hub traded              | **0**                                                |
| Cloud requests for one hub inbound sync pass / one upload pass        | 3 / 3                                                |
| Phase 4 (same suite, earlier): upload batching                        | 136 commands in 25 requests; idle pass 2 requests    |

## Derived (not measured)

- **Cloud requests scale with branches, not devices.** Terminals have no cloud client at all; only
  the hub talks to the cloud. With _n_ devices each running its own runtime (the alternative this
  phase avoids), idle polling would be _n_ × the hub's idle requests; with one hub it is 1 ×.
  Compared with today's cloud-only POS, each order no longer costs a Worker request and a
  Supabase transaction while the branch trades locally; uploads go in batches of up to 50 commands.
- **Supabase CPU, connections, egress, Worker CPU and Hyperdrive** were **not measured**: the hub
  path has not run against staging Postgres or a deployed Worker (Phase 4 L-5 / TD-P4-POSTGRES-INGEST).
- Remote commands add no polling: they ride the hub's existing inbox read. Migration 0049 adds one
  index; listing commands is one indexed query on request only.
- Update checks (if configured) are two requests a day to the release host, not to Seramet's cloud.

## Hub memory

Not measured separately in Phase 5 (the in-process test shares memory with the terminals and the
test runner). Phase 3 measured the runtime at ~80 MiB idle, ~180 MiB after 300 open orders on
Linux, above the 150 MB target (TD-370-MEMORY, still open).
