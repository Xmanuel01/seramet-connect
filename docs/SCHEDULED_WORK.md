# Scheduled work: why a one-minute cron

Written 2026-12-13 in answer to the production audit's question "justify the one-minute cron or
make it event-driven". Source: [src/server/workers.ts](../src/server/workers.ts)
(`scheduleDurableWork`, `findTenantsWithSweepWork`), wired in
[src/server.ts](../src/server.ts) and
[src/server/nitro-cloudflare-events.ts](../src/server/nitro-cloudflare-events.ts).

## What the tick does

Each tick runs one bounded pass; it does not do the work itself. It enqueues durable jobs onto
`seramet-production-live-work`, where the queue consumer does the work with leases, retries and a
dead-letter queue.

| Cadence                                               | Jobs                                                                                                                                               | Why it cannot simply wait for an event                                                                                                                                                                                  |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every minute, only for restaurants that have due work | Scheduled order release, integration outbox recovery, M-Pesa prompt status check, CRM campaign dispatch, guest lifecycle and notification dispatch | Each is driven by a **clock**, not by a write: a pre-order becomes due at 18:30, an unanswered M-Pesa prompt times out, a marketplace call failed and must be retried. No request arrives at that moment to trigger it. |
| Every 5 minutes                                       | Daily summary dispatch                                                                                                                             | Each branch picks its own send time.                                                                                                                                                                                    |
| Hourly or daily at fixed minutes                      | Aggregations, recalculations, retention                                                                                                            | Staggered (minutes 5, 10, 20, 25, 30, 40, 55) so they never share a tick.                                                                                                                                               |
| Minute 7 of every 10                                  | Operational history pruning                                                                                                                        | Bounded deletes.                                                                                                                                                                                                        |

## Why the idle cost is small

- Before writing anything, `findTenantsWithSweepWork` runs one probe per job type, all sent as a
  single statement (one Hyperdrive query per tick; TD-312-cron-probes). A restaurant
  with nothing due gets **no job row and no queue message**
  (tested in [sweep-work.test.ts](../src/server/sweep-work.test.ts),
  "writes no job row for a restaurant with nothing to do").
- Job rows carry an idempotency key per restaurant, type and minute (or hour), inserted with
  `ON CONFLICT DO NOTHING`, so an overlapping or repeated tick cannot double-schedule.
- The consumer batches up to 50 messages and reloads configuration once per batch.

## Why not purely event-driven

Order writes and webhooks already enqueue their own work directly. What remains on the tick is
time-based by nature. Cloudflare has no per-item timers short of a Durable Object alarm per
restaurant; moving to alarms would replace one cheap global tick with one alarm per restaurant and
still need the same recovery sweep for missed alarms. The trade is not worth it at current scale.

## Revisit when

- Production analytics show tick CPU time or queue messages growing with restaurant count rather
  than with due work, or
- a job type's probe becomes expensive (it then needs its own index or an event trigger).

## Open item

The production cron trigger is **not declared in source**: `cloudflareBuildConfig` sets no
`triggers`, and only [wrangler.example.jsonc](../wrangler.example.jsonc) shows `*/1 * * * *`.
The live trigger was therefore set outside the repository (dashboard). The owner should confirm
the live value in Cloudflare and decide whether to declare it in `cloudflareBuildConfig` so every
deploy carries it. Tracked as PRR-AUDIT-CRON.
