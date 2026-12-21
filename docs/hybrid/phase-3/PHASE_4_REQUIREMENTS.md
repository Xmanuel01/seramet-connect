# Phase 4 requirements

What must exist before any real restaurant trades on the local runtime, in dependency order.

1. **Authoritative ingestion endpoint (cloud).** Accepts `local_outbound_commands` in
   `local_sequence` order with their idempotency keys, epoch and fencing token, payload hash and
   revision span; replays each through the existing idempotent `commitMutation` path in the
   cloud (never trusting local results); refuses a fenced epoch; returns per-command outcomes.
   Needs its own capability on top of the sync credential (the Phase 2 credential grants no
   business write and must stay that way), its own rate limits and certification.
2. **Conflict policy and queue.** Single-writer ownership makes most commands conflict-free;
   the remainder (cloud and till both changed configuration-dependent data, stock below zero,
   period closed in the cloud while the till traded) go to a review queue with a defined
   resolution per type. No automatic overwrite of financial records.
3. **Cloud-side authority lease** enforced on both sides: while a branch is under local
   authority the cloud refuses conflicting writes for that branch (or routes them to the till);
   the epoch and fencing token come from the cloud lease, not only the till.
4. **Reconciliation**: cash totals, invoices, stock and ledger compared between till and cloud
   after upload, with a report; verification of offline M-Pesa/card references against provider
   records.
5. **Fiscal submission** (eTIMS) of locally issued documents after upload, with the
   NOT_SUBMITTED status replaced by the authority's result.
6. **Wire the routing module into the POS** (`hybrid-execution-router.ts`), including the
   offline shell for the TanStack Start application (client build or service worker) and a
   visible mode indicator.
7. **Windows certification** of the service host, ACLs, DPAPI, spooler printing and USB printers
   on real till hardware; power-loss drills; signed installer and update channel (installer and
   updates may be Phase 5).
8. **Events for remaining modules** (TD-366-EVENT-COVERAGE) where the till needs them.
9. **Performance**: reduce per-command working-set loading (TD-370-WORKING-SET) and bound memory
   (TD-370-MEMORY) before a busy branch pilots.
10. **Operational**: retention of local inbound events and uploaded outbound rows, backup key
    escrow, monitoring of HELD backlog age in the cloud.

Phase 4 status (2026-12-19): items 1–4 are implemented in `feature/hybrid-phase-4-bidirectional-sync` ([Phase 4 docs](../phase-4/README.md)); 5–7 and parts of 8–10 move to [Phase 5](../phase-4/PHASE_5_REQUIREMENTS.md).

Only after 1–7 are certified may `environment` be `production` with local authority, and only
with the owner's explicit approval per restaurant.
