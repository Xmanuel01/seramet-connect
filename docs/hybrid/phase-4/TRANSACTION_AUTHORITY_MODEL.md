# Transaction authority model

Extends Phase 3 ([Phase 3 authority](../phase-3/TRANSACTION_AUTHORITY.md)). One writer per
branch at any time: either the cloud (default, every existing restaurant) or one enrolled till.

## Cloud records

- `hybrid_branch_authority (tenant, branch) → mode CLOUD|LOCAL, epoch, device`.
- `hybrid_authority_epochs` — one row per grant: `ACTIVE | RELEASED | REVOKED`, SHA-256 of the
  fencing token, the undelivered token (erased once the till confirms), `accept_through_sequence`
  set when the epoch ends. A partial unique index allows one ACTIVE epoch per branch.

## Lifecycle

```mermaid
stateDiagram-v2
  [*] --> CLOUD
  CLOUD --> GRANTED: manager grants (CAS on expected epoch; ingestion enabled for platform, tenant policy and device); branch stays CLOUD, the cloud keeps selling
  GRANTED --> LOCAL_CONFIRMED: till reads epoch + token, stores it, confirms within 10 minutes; the confirmation switches the branch to LOCAL and erases the token; only then does the till sell
  GRANTED --> CLOUD: not confirmed in time (lapses; closed REVOKED, confirmation refused AUTHORITY_GRANT_LAPSED), or a manager revokes it (cancelled)
  LOCAL_CONFIRMED --> HANDOVER_REQUESTED: manager non-forced revoke (inbox AUTHORITY_REVOKED)
  HANDOVER_REQUESTED --> CLOUD: till stops selling, uploads all, releases (refused while anything is unsent)
  LOCAL_CONFIRMED --> CLOUD: manager FORCED revoke (till unreachable); accept_through = ingest_sequence
```

A pending grant is the branch row in mode CLOUD naming the installation and the new epoch, with that
epoch ACTIVE. While pending, the epoch cannot write (ingestion holds its commands as
`AUTHORITY_FENCED`, code `EPOCH_NOT_CONFIRMED`, and the commit guard refuses it) and a second grant is
refused (`AUTHORITY_PENDING`) unless the first has lapsed.

## Enforcement

| Where                                                                | Rule                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud commit (inside the SQL batch, only for restaurants in capture) | interactive writers refused for a LOCAL branch and for till-owned records; system writers refused for till-owned records; the epoch holder must match an ACTIVE epoch or an upload number within `accept_through_sequence` → `HYBRID_WRITER_FENCED` (409) |
| Cloud ingestion                                                      | epoch/token/device/sequence check per command ([ingestion](EVENT_INGESTION_SPECIFICATION.md) step 4)                                                                                                                                                      |
| Till                                                                 | local commits need `mode = LOCAL_AUTHORITY` and the current epoch and token in the same SQLite statement (Phase 3 fence); a cloud epoch is adopted only if newer than any epoch used before; after a restore only once an inbound pass has caught up      |
| Till, cloud-owned records                                            | changed only by delegation to the cloud while online, under the till's epoch; offline refused (`CLOUD_RECORD_NEEDS_CONNECTION`)                                                                                                                           |
| Device revocation                                                    | ends the installation's epochs and returns the branch to CLOUD in the same batch                                                                                                                                                                          |

## Partitions

- The cloud never takes a branch back on its own because a till went quiet. A manager decides.
- A forced revocation cannot reach an offline till. It keeps selling until it next connects; those
  sales arrive later and are held as `AUTHORITY_FENCED`, visible on the conflicts list and in the
  branch status, never silently accepted or dropped. The manager decides each (tested:
  "holds a till's sales for review after a forced revocation, and accepts them on retry").
- Sessions on an offline till expire after 72 hours of no cloud confirmation, sensitive actions
  after 12 (Phase 3), so a cut-off till cannot trade indefinitely.
- Production guard: a till whose runtime environment is `production` refuses to grant itself a
  branch (`LOCAL_AUTHORITY_NOT_CERTIFIED`). It takes one only from the cloud's grant, which a
  manager asks for by turning on offline sales ([trial](../phase-6/OFFLINE_SALES_TRIAL.md)).

## Recovery after unexpected shutdown

Authority state, token and queue are in SQLite (WAL, synchronous FULL, Phase 3). After a restart
the till resumes with the same epoch and continues the upload where the cloud's mark says (tested:
restart between two lost acknowledgements). After a restore from backup the till is SUSPENDED,
its old token is gone, and a manager must retire the old epoch and grant a new one (tested).
