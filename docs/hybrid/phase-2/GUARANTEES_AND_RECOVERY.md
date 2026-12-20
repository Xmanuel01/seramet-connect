# Ordering, idempotency, replay, recovery and retention

## Atomicity

- Events are inserted by one statement in the same SERIALIZABLE batch that writes the records,
  `mutation_commits`, audit and follow-up jobs (`persistState`). Any failure rolls all of it back:
  a failed commit leaves no event, and a committed change always has its events.
- The insert only writes rows when the read-model row is at this commit's new revision and
  capture is on, so it cannot attach events to another commit.
- If capture is switched on or off between the commit's read and its write, the guard in the
  `mutation_commits` insert fails the whole batch with the existing "changed concurrently, retry"
  `409`. Test: "refuses a commit whose capture state changed after it was read".
- Event derivation validates every event against the contract before the batch is sent. A record
  type without a contract fails the commit instead of losing its event (capture-on restaurants).

## Ordering

| Guarantee                                                                                                                        | Why it holds                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Positions are strictly increasing and gap-free per restaurant                                                                    | Assigned from `event_sequence` in the same row update that advances the revision; the update is serialized per restaurant.                |
| A position is never visible before a lower one                                                                                   | A commit can only start from the revision its predecessor committed, so its positions are assigned after the predecessor's are committed. |
| Events of one commit are contiguous and share `commitRevision`                                                                   | One insert assigns `event_sequence - N + 1 … event_sequence`.                                                                             |
| Within a commit, records appear in the repository's write order (orders, bills, intents, …, payments collections, then removals) | `recordChanges` follows `flattenState`.                                                                                                   |
| Per record, `aggregateVersion` increases by one per change                                                                       | Equals `authoritative_records.version` after the commit.                                                                                  |
| A consumer never skips a committed event by advancing to `nextCursor`                                                            | See [SYNC_API.md](SYNC_API.md#cursor-rules).                                                                                              |

Concurrency cost: none added. Commits of one restaurant were already serialized by the revision
compare-and-set; positions ride on the same row. Two terminals committing at once still produce
one success and one `409` that the client retries, as before Phase 2.

Limits: ordering is per restaurant, not global. Branch consumers see a filtered subsequence
(gaps in their view are other branches' positions, not missing events). Missing-event detection
for a consumer is: positions served are strictly increasing; a jump in `aggregateVersion` for a
record means an intermediate change was not seen (for example a record changed while capture was
off) and the record must be refetched.

## Idempotency

| Operation                                                                                        | Protection                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Order, payment, invoice, receipt, refund, journal, inventory movement (all transaction commands) | Existing `mutation_commits`: idempotency key unique per restaurant, request hash and actor checked; a retry replays the stored result and writes no new records or events; a key reused for a different request is refused with `409`. Phase 2 adds tests that retries create no duplicate events. |
| Concurrent submissions from several terminals                                                    | Existing revision compare-and-set (`UNIQUE(tenant_id, base_revision)`).                                                                                                                                                                                                                            |
| Marketplace orders                                                                               | Existing marketplace idempotency (`integration_outbox`, `provider_events`, PR #304) unchanged.                                                                                                                                                                                                     |
| Sync acknowledgements                                                                            | Monotonic `MAX`-style update; repeating or reordering acks is harmless.                                                                                                                                                                                                                            |
| Failure reports                                                                                  | One row per installation and event; repeats increment attempts.                                                                                                                                                                                                                                    |
| Enrollment                                                                                       | `UNIQUE(tenant_id, registration_key)`, bound to its hardware device; one active enrollment per device.                                                                                                                                                                                             |
| Event retrieval                                                                                  | Read-only; repeating a page returns the same events (until retention removes them).                                                                                                                                                                                                                |

Financial correctness over performance: nothing in Phase 2 retries a business command
automatically, and no sync operation writes business data.

## Replay and recovery

| Failure                                                           | What happens                                                                                                                                                      |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network drop during pull                                          | Nothing changes server-side; pull again from the same cursor.                                                                                                     |
| Network drop after the installation applied events but before ack | Ack is retried; repeated or older acks are harmless. Events re-served before the ack carry the same positions and ids, so the consumer de-duplicates by position. |
| Installation crash                                                | Resume from its stored local cursor; the server checkpoint is a lower bound.                                                                                      |
| Worker terminated mid-request                                     | Reads have no effect; ack and replay are single atomic batches.                                                                                                   |
| Worker terminated mid-commit                                      | The database rolls the whole batch back: no record, no event. The client retries the command with the same key.                                                   |
| Event repeatedly fails to apply                                   | Reported in ack; backoff with jitter; quarantined at the fifth attempt; retained until a manager resolves it.                                                     |
| Cursor ahead of the stream                                        | `409 CURSOR_AHEAD`; resync.                                                                                                                                       |
| Cursor older than retained history                                | `410 RESYNC_REQUIRED`; resync (checkpoint to head) and rebuild local state from a snapshot (Phase 3).                                                             |
| Deliberate re-delivery                                            | `POST replay` within retained history. Audited. Only notifications are re-sent.                                                                                   |
| Stored event fails its hash                                       | Not served (`500 EVENT_INTEGRITY_FAILED` with its position); investigate before resuming.                                                                         |

Replay cannot recreate a financial transaction or repeat an external side effect: the sync API
has no path to the commit function, provider adapters or payment code. Tests check that
`mutation_commits` and the restaurant state are unchanged after replay.

### Snapshot strategy for stale installations

Phase 2 installations hold no local business state, so `resync` resets the checkpoint to the head
and reports `snapshotRequired`. Phase 3 adds scoped snapshot endpoints whose responses carry the
head position they were read at; the installation then continues from that position, using
`recordHash` and `aggregateVersion` to verify each record it holds.

## Retention

Runs hourly at minute 37 inside the existing scheduled worker (`pruneSyncEventHistory`):

1. One read lists restaurants that still hold events, with their slowest active checkpoint and
   oldest unresolved failure. With no installation anywhere this is the only statement.
2. Per restaurant, at most 5,000 events are deleted per run: positions at or below
   `min(slowest active checkpoint, oldest unresolved failure − 1)` that are older than the
   minimum retention (default 72 hours, `HYBRID_SYNC_MIN_RETENTION_HOURS`, bounded 1–720), plus
   anything older than the maximum retention (default 30 days, `HYBRID_SYNC_MAX_RETENTION_DAYS`,
   bounded 1–365) regardless of consumers.
3. Revoked installations hold nothing. An installation offline longer than the maximum retention
   gets `410 RESYNC_REQUIRED` and resynchronises.

Events are a synchronisation stream, separate from permanent records: sales, invoices,
receipts, payments, journals, day closes, `mutation_commits` and `audit_events` are never touched
by this retention, so financial audit obligations are unaffected.
