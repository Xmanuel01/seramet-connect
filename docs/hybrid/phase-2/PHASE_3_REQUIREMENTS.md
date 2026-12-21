# Phase 3 integration requirements

Renumbered sequence (owner directive of 2026-12-19): Phase 2 is the cloud foundation in this PR.
The former Phase 2 (Windows companion) and former Phase 3 (shadow local reads) become Phase 3
and later, in this order of dependency:

1. **Companion client (Windows x64, extending `local-print-bridge`).** Packaging, signing,
   install/upgrade/uninstall and reboot-before-login start remain as described in
   `docs/hybrid/PHASE_1_FOUNDATION.md`. New: store the `ssd1.` credential in the OS credential
   store (never in plain files or logs), call `credentials/rotate` when `rotationRecommended` is
   true, honour `pollAfterMs` and send `idle`, retry network errors with `retryDelayMs`.
2. **Consumer loop.** Keep a durable local cursor; apply each page in one local transaction, then
   ack. De-duplicate by `sequence`; verify `payloadHash`; ignore unknown event types; treat an
   `aggregateVersion` jump as "refetch this record". Report failures with upper-case codes only.
3. **Snapshot endpoints (cloud).** Branch-scoped, bounded, paginated reads of the records a
   projection needs, each response stamped with the head position read in the same transaction.
   `resync` and `410 RESYNC_REQUIRED` lead here. Must reuse the authoritative read paths
   (`loadWorkingSet`, `loadRecords`) and their tenant checks.
4. **Configuration projections.** Reload when `GET status` returns a new `configurationRevision`.
   Decide whether configuration writers should also emit events (TD-366-EVENT-COVERAGE).
5. **Events for the remaining modules** that a local projection needs (procurement, prep,
   cookbook, period close, integration acknowledgements): each module's write path must insert
   its events in its own transaction using the same stream counter, which means taking the
   read-model row lock in those transactions; measure the contention first.
6. **Shadow parity.** Compare local projections with cloud reads (freshness, totals) before any
   local read is used for decisions.

Required before any local write authority (Phase 4+): local transactional outbox, authority
epoch, `localCommandEnvelopeSchema` submission endpoint that replays through the existing
idempotent commit path, conflict queue, and the power-loss and recovery drills listed in the
Phase 1 plan. Offline financial writes stay disabled until then.

Cloud items to keep:

- The sync credential grants no business write. Do not widen it; a submission endpoint needs its
  own capability and certification.
- Keep the capture guard and the single-statement insert; a feature that writes transaction
  state outside `persistState` must not be added without events.
- Re-measure resource use with a real installation polling (see RESOURCES_AND_PERFORMANCE.md).
