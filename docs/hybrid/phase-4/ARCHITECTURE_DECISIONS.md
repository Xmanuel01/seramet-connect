# Architecture decision records (Phase 4)

## ADR P4-1 — Replay the till's commands in the cloud; never import its results

**Status:** accepted (implemented). **Context:** a till that traded offline has committed results
(orders, invoices, payments, stock movements). Importing them would make the cloud trust amounts,
permissions and stock computed on a device that could be tampered with, stale or buggy.

**Decision:** the till uploads each _command_ (action, payload, actor, clock, committed
fingerprints). The cloud runs it again through `commitMutation`, the same function cloud-only
restaurants use, under a replay context that fixes the clock to the till's commit time, seeds
generated identifiers from the command id, and uses the till's record namespace
(`src/hybrid/replay-context.ts`). The cloud then compares SHA-256 business fingerprints of the
changed records with the till's. Equal: accepted. Different: held as `BUSINESS_DIVERGENCE`.

**Consequences:** amounts, taxes, permissions and stock are recomputed server-side from current
rules and the actor's current access; a forged or buggy result cannot enter the books. Cost: the
cloud does the business work once per uploaded command (measured ~46 prepared statements per
command against ~38 for the same command in cloud-only mode, see
[benchmarks](RESOURCE_BENCHMARKS.md)). Replay requires deterministic rules: global `Date` and
`crypto.randomUUID` are replaced only for the synchronous rule call, and nesting or async rules
are refused.

**Rejected alternatives:** shipping result rows (trusts the device); CRDT merges (no meaning for
money); last-write-wins (forbidden for payments, invoices, refunds and journals).

## ADR P4-2 — Authority epochs are issued by the cloud and enforced inside the commit

**Status:** accepted (implemented). **Context:** Phase 3 let a till grant itself local authority
(test environments only). Two writers for one branch (a cloud screen and a till) would be
uncontrolled active-active. An expiring lease alone cannot stop an offline till.

**Decision:** a manager grants a branch to one installation (`hybrid_branch_authority` = LOCAL,
`hybrid_authority_epochs` ACTIVE, compare-and-set on the expected epoch). The fencing token is
shown to the till once and erased after it confirms. While LOCAL, the cloud's own interactive
writes for that branch are refused by a guard _inside the same SQL batch as the commit_
(`HYBRID_WRITER_FENCED`, 409), so no race between a check and a write exists. The cloud never
moves authority back because a till is unreachable: a manager does it, either as a handover
request (till uploads everything, then releases) or as a forced revocation, after which
everything the till recorded beyond the accepted sequence is held for review (`AUTHORITY_FENCED`)
instead of being accepted or dropped.

**Consequences:** split brain is prevented for interactive writers; a forced revocation turns
the unavoidable offline overlap into reviewable conflicts. Records the till created stay
till-owned (`hybrid_owned_records`) and cloud system writes cannot overwrite them either. The till
still refuses cloud epochs while its runtime `environment` is `production`
(`LOCAL_AUTHORITY_NOT_CERTIFIED`) until Phase 5 certifies Windows and the POS wiring.

## ADR P4-3 — One day summary function on both sides for reconciliation

**Status:** accepted (implemented). **Decision:** `summariseBranchDay` (`src/hybrid/reconciliation.ts`)
runs on the till over its SQLite state and in the cloud over the authoritative state, in minor
units; `compareDaySummaries` lists missing ids on either side, count and amount mismatches, and
integrity faults. Pending uploads, held commands or unverified references make a day INCOMPLETE
whatever the totals say. Results are stored on both sides (`hybrid_reconciliation_runs`,
`local_reconciliation_runs`). Corrections go through the existing finance workflows
(compensating entries), never by editing history.

**Consequence:** the cloud check loads the tenant's full state for the day on request (one
manager or till action), not on a schedule; see limitation L-6.

## ADR P4-4 — Upload order uses a durable upload sequence, not timestamps

**Status:** accepted (implemented). Each outbound command gets a gap-free upload number when it is
first sent; the cloud keeps a high-water mark per installation (`sync_devices.ingest_sequence`)
and accepts only the next number. A reused number with a different command is refused
(`SEQUENCE_REUSED`) and the till renumbers; the same command under a new number is recorded as a
duplicate alias. Device clocks are used only for business dates and bounded by a tolerance
(`CLOCK_AHEAD_OF_CLOUD`, `CLOCK_BEFORE_EPOCH`). See [event ordering](EVENT_ORDERING.md).
