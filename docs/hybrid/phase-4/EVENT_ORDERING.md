# Event ordering model

| Identity / order field                                                                                | Where                                            | Purpose                                                                              |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `commandId` (UUID)                                                                                    | till, per command                                | global identity of a till command; unique per tenant in the cloud                    |
| `idempotencyKey`                                                                                      | till, per command                                | the request's key; the cloud key is `hybrid:<device>:<key>`                          |
| `local_sequence`                                                                                      | till                                             | commit order on the till (Phase 3)                                                   |
| `uploadSequence`                                                                                      | till, assigned durably at first upload, gap-free | the cloud accepts only `ingest_sequence + 1`                                         |
| `ingest_sequence`                                                                                     | cloud, per installation                          | high-water of processed upload numbers                                               |
| `authorityEpoch` + fencing token                                                                      | both                                             | which grant the command was made under                                               |
| `namespaceEpoch`                                                                                      | till                                             | which record-number namespace (0, or n after the n-th restore)                       |
| `clockAt` / `committedAt`                                                                             | till                                             | business time for replay; bounded by tolerance, never used to order                  |
| `payloadHash` (SHA-256)                                                                               | till                                             | integrity of action + payload                                                        |
| `changes[].fingerprint`                                                                               | till                                             | integrity of the business result                                                     |
| cloud `domain_events.sequence`, `commit_revision`, `aggregateVersion`, `correlationId`, `causationId` | cloud (Phase 2)                                  | order and lineage of the cloud's resulting events; causation = cloud idempotency key |

## Rules

1. Order is by `uploadSequence`, never by timestamps. Device clocks can be wrong; a clock more
   than 10 minutes ahead of the cloud, or before the epoch was granted, holds the command
   (`CLOCK_SKEW`).
2. The cloud processes a batch strictly in order and stops at the first command it cannot
   decide now (retryable error, gap or reused number). Nothing after a stop is processed, so the
   high-water mark can never skip a command.
3. A **held** command does not stop the queue: it is recorded (`QUARANTINED`), the high-water
   moves on, and later commands that touch the same records are held as `BLOCKED` with
   `waitingFor`. Unrelated commands keep flowing. Retrying the held command releases its waiting
   commands in order (cascade).
4. The till assigns upload numbers in `local_sequence` order inside a write transaction and
   never reuses one. After a restore from an older backup the cloud answers `SEQUENCE_REUSED`;
   the till renumbers its unsent commands above the cloud's mark, and commands the cloud already
   has are recognised by `commandId` and recorded as duplicates (tested).
5. Inbound events keep Phase 2 ordering: the checkpoint only advances over a fully applied page
   and stops before a corrupt event.

```mermaid
sequenceDiagram
  participant T as Till
  participant C as Cloud
  T->>C: commands 7,8,9
  C-->>T: 7 ACCEPTED, 8 QUARANTINED (closed period), 9 BLOCKED (waits for 8)
  T->>C: commands 10,11
  C-->>T: 10 ACCEPTED (unrelated), 11 BLOCKED
  Note over C: manager reopens the month, RETRY 8
  C->>C: 8 RETRIED, then 9 and 11 RETRIED in order
  C-->>T: inbox CONFLICT_RESOLVED
```
