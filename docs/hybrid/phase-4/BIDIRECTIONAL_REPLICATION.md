# Bidirectional replication specification

## Cloud → till (Phase 2/3, extended)

Unchanged transport: the till pulls `GET events?after=<checkpoint>` (indexed by
`(tenant_id, sequence)`), fetches only the records those events name (`snapshot/records/by-key`),
applies them and the checkpoint in one SQLite transaction, then acknowledges. Full snapshots are
used only for bootstrap and `RESYNC_REQUIRED` ([snapshots](SNAPSHOT_AND_RESYNC.md)).

Phase 4 changes on the till (`src/local-runtime/sync-client.ts`):

| Event                                                                                                                                    | Outcome                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| The cloud's replay of a command this till still holds (causation `hybrid:<this device>:<key>`, key present in `local_outbound_commands`) | `ALREADY_CURRENT` — nothing to apply                           |
| The cloud's replay of this till's own command that the till no longer holds (restored from an older backup)                              | applied like any cloud change; this returns the lost sales     |
| A cloud change to a record this till owns                                                                                                | `DEFERRED_LOCAL_AUTHORITY` — kept for review, never overwrites |
| Any other visible change                                                                                                                 | applied if newer than the local version                        |

What the cloud delivers this way is whatever the Phase 2 event contracts cover: menu, products,
prices, taxes, configuration, permissions, marketplace orders, inventory, financial periods and
device state, as far as those modules emit events (TD-366-EVENT-COVERAGE lists the gaps).
Device revocation is also enforced at the credential: a revoked till gets 401/403 on every call.

**Historical prices are preserved.** Order lines carry their own unit price and tax; a later menu
price event changes the catalogue record only, never a completed order. The replay context makes
the cloud recompute a command with the till's commit time, so time-dependent rules use the same
instant on both sides.

Additionally, the till receives targeted messages through its **inbox** (`hybrid_device_inbox`):
`AUTHORITY_GRANTED`, `AUTHORITY_REVOKED` (with `forced`), `PAYMENT_REFERENCE_VERIFIED`,
`PAYMENT_REFERENCE_REJECTED`, `CONFLICT_RESOLVED`. Each is applied once (`local_inbox_applied`)
and then acknowledged.

## Till → cloud (new)

See [ingestion](EVENT_INGESTION_SPECIFICATION.md). Commands, not events or rows, are uploaded;
the cloud's replay produces the cloud's own domain events, which other installations and
reporting then receive through the normal stream.

## Remote configuration

Configuration changes made in the cloud reach the till only as versioned events through the same
stream. They do not bypass authority: while a till holds the branch, every interactive write the
cloud makes through the transaction repository for that branch is refused
(`HYBRID_WRITER_FENCED`). Configuration modules that do not write through that repository
(menu, prices, staff) stay cloud-authoritative and reach the till as events.
