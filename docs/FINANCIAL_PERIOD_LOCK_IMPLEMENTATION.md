# Release 5B.3 — staged financial locking

This independent hardening change enforces the existing dayclose.reopen grant,
tenant, assigned active branch, and a nonblank string reason at the shared domain
command boundary. Selecting a different assigned branch requires selecting that
branch as active. Previous snapshots are retained. No monthly/quarterly/annual
lock or close is enabled.

## Remaining posting-gate design (not implemented)

The schema foundation in PR #285 must pass its required checks first. The
following is a proposed design for review, not an available financial control.

- Resolve the authoritative effective posting date, tenant and branch at each
  financial write; distinguish historical document identity from posting date.
- Cover commitMutation, saveState, direct ledger services, inventory/procurement,
  stored-value and loyalty services, payment and marketplace callbacks, offline
  sync, imports, reconciliation and durable workers. Inventory each write path
  with tests before activating any lock.
- Serialize closure and postings on the same database-owned branch gate, in the
  same transaction as journal posting and period state changes. Database triggers
  must protect direct SQL paths; a preflight lookup alone cannot prevent races.
- Validate both old and new effective dates for updates; immutable journals
  require source-linked corrections rather than edits.
- Separate ingestion of provider evidence from financial application; a late
  payment must not be discarded or moved to another period without an explicit
  authorized accounting treatment.
- Verify scope, lock state, idempotency and exact revision inside the transaction.
  A future close must commit lock, immutable report and audit atomically.
- Prove both orderings of close/post races using separate disposable PostgreSQL
  connections. Verify rollback, offline replay, mixed branches and provider retries.

Do not expose any period-lock creation or finalisation command before the full
posting-path inventory and mandatory concurrency/security tests pass. Existing
daily locks remain unchanged. No production migration or promotion is authorized
by this document.
