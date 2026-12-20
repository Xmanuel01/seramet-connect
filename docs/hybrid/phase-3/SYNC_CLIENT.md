# Synchronisation client and bootstrap

Files: `cloud-client.ts`, `bootstrap.ts`, `sync-client.ts`; cloud side
`src/server/hybrid-snapshot-store.ts`, `src/hybrid/snapshot-contract.ts` and four routes added to
`src/server/hybrid-sync-api.ts`. Builds on [Phase 2 sync API v1](../phase-2/SYNC_API.md).

## Enrollment

A manager enrols the till in Seramet (Phase 2 `POST devices` on a trusted hardware device) and
receives an installation credential (`ssd1.…`). It is given to the runtime once
(`seramet-runtime enroll --credential-file F` or `POST /local/v1/installation/enroll`) and kept in
the secret store (DPAPI on Windows). The credential grants only sync reads for one restaurant
and branch; it cannot change business data in the cloud. No Supabase or Cloudflare key is ever on
the till.

## Bootstrap

New device-authenticated cloud routes (all read-only, branch-scoped, bounded):

| Route                                  | Returns                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `GET snapshot/manifest`                | Event stream head, cloud schema version, row count per snapshot table, read in one transaction               |
| `GET snapshot/table?name&cursor&limit` | One allowlisted table, scoped to the tenant and branch, keyset-paged (≤500 rows, ≤512 KiB), secrets redacted |
| `GET snapshot/records?cursor&limit`    | The branch's transaction working set (`state:` and `payments:` records), keyset-paged, with the head         |
| `POST snapshot/records/by-key`         | Up to 200 named records, for applying events                                                                 |

Procedure (`runBootstrap`): read the manifest; check the cloud schema equals the runtime's (47);
download each table in dependency order and then the working set, **each page applied in one
local transaction together with its progress row**, so an interrupted bootstrap resumes at the
last page (tested); records move forward by version only. Then **validate**: row counts equal a
fresh manifest, the tenant and branch exist, at least one active cash payment method, one order
channel and one member of staff with a PIN. Only then does the installation become READY, in
SHADOW mode, with the inbound checkpoint set to the lowest stream head any page was read at.
Events after that point are replayed from the stream; replaying one already reflected is
harmless. Nothing outside the enrolled branch is downloaded (tested).

## Inbound events

```mermaid
sequenceDiagram
  participant S as SyncClient
  participant C as Cloud sync API
  participant DB as Local SQLite
  S->>C: GET events?after=checkpoint
  C-->>S: page (events, nextCursor, head, pollAfterMs)
  S->>S: verify each payloadHash (stop before a corrupt event)
  S->>C: POST snapshot/records/by-key (records the events name)
  S->>DB: one transaction: upsert records (version-forward), de-dup rows,<br/>outcomes, checkpoint
  S->>C: POST ack(nextCursor)
  Note over S,C: a crash between commit and ack only repeats the ack
```

- **De-duplication**: `local_inbound_events` keyed by sequence and event id.
- **Outcomes**: APPLIED, ALREADY_CURRENT (local version ≥ cloud), NOT_VISIBLE (record no longer
  in the branch), UNKNOWN_TYPE (newer event type: skipped, not fatal), DEFERRED_LOCAL_AUTHORITY
  (event for a record this installation owns: kept for review, never applied over it).
- **Never acknowledge before durable application** (tested: a page whose local application fails
  is not acknowledged and is retried).
- **Configuration**: when `GET status` reports a new configuration revision, the client re-reads
  the configuration tables, replaces the local copy in one transaction, renews staff
  confirmations and revokes sessions of removed staff.

## Failure classification

`CloudRequestError.kind`: `NETWORK` (no connection, DNS, timeout), `UNAVAILABLE` (429 or 5xx),
`AUTHENTICATION` (401/403: credential revoked or expired, sync stops until re-enrolment),
`CURSOR` (409/410: resync needed), `REJECTED` (other 4xx), `PROTOCOL` (unexpected response).
Failures back off exponentially from 5 s to 5 minutes (configurable) using the Phase 2 retry
helper; the server's `pollAfterMs` hint is honoured when caught up; pages are fetched
immediately while more remain. Diagnostics show the last error code, consecutive failures and
next poll time.

## Outbound

Every local commit writes a `local_outbound_commands` row (epoch, fencing token, action, actor,
payload and hash, base and new revision, first and last event sequence) and its domain events in
the same transaction. Status is **HELD**. Phase 3 has no upload: the cloud has no certified
ingestion endpoint, conflict policy or reconciliation for local transactions, and the directive
forbids enabling it before they exist. The queue is durable, ordered and gap-free, ready for
Phase 4 ([requirements](PHASE_4_REQUIREMENTS.md)). Bidirectional sync is **not** complete.

## Network use

Bootstrap of the test branch: one manifest, one request per table page (29 tables), working-set
pages and a final manifest. Steady state: one events request per poll (5 s while busy, backing
off to 5 minutes when idle), one by-key request per page with changes, one ack per page. No
network use for local commands. Per-installation cloud statement cost is as estimated in Phase 2
(TD-366-SYNC-BUDGET); it was **not measured** against a live cloud in Phase 3.
