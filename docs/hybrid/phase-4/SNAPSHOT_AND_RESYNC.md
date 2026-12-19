# Snapshot and resynchronisation procedures

Bootstrap and resynchronisation are Phase 3 mechanisms ([Phase 3 sync client](../phase-3/SYNC_CLIENT.md)),
unchanged in transport: versioned manifest, per-table pages with integrity hashes, resumable
progress (`local_bootstrap_progress`), a consistent event checkpoint taken with the manifest,
schema compatibility check, and only the installation's tenant and branch.

Phase 4 rules on top:

1. **Unsent sales are never overwritten.** A resync applies cloud records except records the
   till owns (`local_owned_records`), and the outbound queue is not touched; held commands upload
   afterwards as usual.
2. **Own echoes after a restore.** If the till lost sales (restored from an older backup), the
   cloud's replay events of those sales are applied on the next inbound pass — that is how the
   till recovers them. While the till still holds a command, its echo is ignored.
3. **No selling after a restore until caught up.** The till adopts a new cloud epoch only after an
   inbound pass has reached the cloud's head since the restore (`inbound_caught_up_at` >
   `restored_at`).
4. **Offline beyond event retention.** The cloud answers `RESYNC_REQUIRED` (410, Phase 2) and the
   till rebuilds from a snapshot; Phase 2 does not prune events an active installation still
   needs. Uploading is independent of the inbound checkpoint and continues meanwhile.

Procedure after a restore from backup (tested in "a till restored from an outdated backup"):

1. Restore (`restoreBackup`, with `acceptLossOfLaterTransactions` if the live database had newer
   sales). The till becomes SUSPENDED with a new record namespace.
2. Start the runtime online. The upload pass re-sends what the image still holds; the cloud
   records duplicates only.
3. A manager force-revokes the old epoch (its token was in the lost database) and grants a new
   one with a reason.
4. The till catches up inbound (recovering its lost sales), then adopts the new epoch and sells
   with new record numbers.
