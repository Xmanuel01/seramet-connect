# Transaction authority, epochs and fencing

`src/local-runtime/authority.ts`; enforcement in `transaction-service.ts`.

## Modes

```mermaid
stateDiagram-v2
  [*] --> SHADOW: bootstrap completes
  SHADOW --> LOCAL_AUTHORITY: grant (manager, reason)<br/>new epoch + fencing token<br/>refused if environment = production
  LOCAL_AUTHORITY --> SUSPENDED: suspend (manager, reason)<br/>or restore from backup
  SUSPENDED --> LOCAL_AUTHORITY: grant (new epoch)
  LOCAL_AUTHORITY --> LOCAL_AUTHORITY: grant again (new epoch, old token dead)
```

| Mode            | Reads | Local business writes                                   |
| --------------- | ----- | ------------------------------------------------------- |
| SHADOW          | yes   | none (`409 LOCAL_WRITE_AUTHORITY_REQUIRED`)             |
| LOCAL_AUTHORITY | yes   | eligible commands, on records this installation created |
| SUSPENDED       | yes   | none                                                    |

Every transition is written to `local_authority_history` and `local_audit_log` with the actor
and reason. Granting needs `device.activate`; suspending needs `settings.branch.manage`.

## Fencing inside the commit

The service reads the current `(mode, epoch, fencing_token)` before it runs the command. The
outbound row written in the same transaction computes its NOT NULL `authority_epoch` column as
`CASE WHEN mode='LOCAL_AUTHORITY' AND epoch=? AND fencing_token=? THEN epoch END` over the
current authority row. If a suspension or a new grant happened in between, the value is NULL,
the insert fails, and the whole commit (records, events, idempotency row) rolls back. The caller
receives `409 LOCAL_WRITE_AUTHORITY_CHANGED`. Every outbound row carries the epoch and token it
committed under, so Phase 4 ingestion can refuse anything from a fenced epoch.

## Why production is refused

Phase 3 is single-authority with no cloud coordination: once the network is gone, nothing can
stop the cloud and the till from both changing the same branch. Exclusive ownership needs a
cloud-side lease that the cloud also enforces on its own writes, plus certified ingestion and
conflict handling (Phase 4). Until then:

- `grant` is refused for an installation whose configuration says `environment: "production"`
  (the default), so no live restaurant can be switched to local writes by accident or by a
  configuration slip;
- even under authority, the till only changes records it created (`local_owned_records`), and
  inbound events for those records are deferred, never applied over local changes
  (`DEFERRED_LOCAL_AUTHORITY`);
- the outbox is HELD, nothing is uploaded.

This is the "no silent authority switching" rule of the directive: the switch is explicit,
audited and refused in production.
