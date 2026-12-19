# Deployment, rollback and recovery

## What merging this PR would change in production

- **Cloud code**: four new read-only, device-authenticated routes under
  `/api/seramet/hybrid/sync/v1/snapshot/…`, two new repository reader methods, and pure moves
  of branch-scope and menu-catalogue helpers out of `seramet-api.ts`. The transaction commit gains
  an optional hook that the cloud never sets. Cloud record identifiers are unchanged.
- **Database**: **no migration**. Schema stays at 47 (Phase 2).
- **Restaurants**: none affected. The snapshot routes answer only enrolled installations, and no
  production installation exists. Local authority is refused for production installations.
- **New artefact**: the local runtime package, built only by `npm run local-runtime:build`, not
  deployed anywhere by CI.

## Order

1. Merge #365 into Phase 1, Phase 1 into main (owner approval), then #366 with migration 0047
   (owner approval, PRR-366-MIGRATION-0047).
2. Retarget this PR to main, rebase if needed, rerun all checks.
3. Owner approval to merge. Deploy follows the normal release gate. No migration step.

## Rollback

- **Cloud**: revert the merge commit. The snapshot routes disappear; nothing else depended on
  them. No data to clean up, no schema to revert.
- **A test installation**: stop the task (`uninstall-service.ps1`). Its database keeps any HELD
  local sales; do not delete `%ProgramData%\Seramet\Runtime` until they are accounted for
  (Phase 3 cannot upload them; for test tills they are test data). Revoke the installation in
  the cloud (Phase 2 `revoke`), which also stops event capture when it was the last one.
- **Suspend local selling immediately**: `POST /local/v1/authority/suspend` (manager) or stop
  the task; the POS keeps using the cloud as today.

## Recovery

- Database corruption at start-up: the runtime refuses to serve; restore the latest verified
  backup ([backup](BACKUP_AND_RECOVERY.md)) or re-bootstrap a new installation if no local
  sales are at stake.
- Lost credential: re-enrol (new installation).
- Lost secret store: backups cannot be decrypted (TD-PNNN-BACKUP-KEY); re-bootstrap.
