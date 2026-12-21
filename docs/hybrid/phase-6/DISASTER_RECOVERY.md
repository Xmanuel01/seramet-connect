# Disaster recovery manual

Applies to a branch hub (Windows PC running the Seramet Local Runtime). The cloud's own backup and
restore are unchanged ([production readiness](../../PRODUCTION_READINESS.md)).

## Scenarios

| Scenario (directive §10)    | What happens                                                                                    | What you do                                                                                      | Tested                                                                   |
| --------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Sudden power loss           | SQLite WAL: every acknowledged sale is on disk; an unfinished one is absent, never half-written | Turn the PC on; the service restarts and checks the database                                     | SIGKILL during 60 orders (Linux); not on Windows hardware                |
| Operating system crash      | Same as power loss                                                                              | Same                                                                                             | as above                                                                 |
| Local database corruption   | Start-up quick check fails; the hub refuses to run; alert `DATABASE_INTEGRITY`                  | Stop selling on the hub (branch moves to cloud, see below); `restore` the latest verified backup | restore drills (Phase 3/4)                                               |
| Extended internet outage    | Hub keeps selling under its lease; upload resumes on reconnect                                  | Keep the hub on; do not uninstall; watch `UPLOAD_DELAYED`                                        | 72-hour, 3-business-day drill                                            |
| Local server (hub) failure  | Terminals report `HUB_UNREACHABLE` and stop                                                     | Force-revoke the hub's authority in the cloud; trade in the cloud; recover the hub's sales later | forced revocation drill (held for review, accepted on retry)             |
| Cloud database unavailable  | Hub with authority keeps selling; a cloud-only branch cannot trade (as today)                   | Wait; the hub uploads later                                                                      | cloud-offline trading tests                                              |
| Interrupted migration       | Download resumes at the last completed page; verification refuses partial data                  | Run `SerametRuntime.exe onboard` again                                                           | interrupted-download test                                                |
| Interrupted software update | The installer backs up and verifies before replacing files; the old files stay if it fails      | Run the installer again (repair)                                                                 | Windows runner smoke (install/repair/upgrade/uninstall); never on a till |
| Hardware replacement        | The new PC gets the backup and the exported backup key                                          | See "Replacing the hub PC"                                                                       | key escrow unit test; restore drills                                     |

## Procedures

### Take and check a backup

`SerametRuntime.exe backup` → verified, encrypted copy in `%ProgramData%\Seramet\Runtime\backups`
(and the mirror folder if configured). `verify-backup FILE` checks one without touching the database.

### Restore on the same PC

1. Stop the service (Task Scheduler → Seramet Local Runtime → End).
2. `SerametRuntime.exe restore FILE`. If the backup is older than sales the hub had made, the
   restore refuses unless `--accept-loss`; with it, the hub re-adopts a new epoch and recovers its
   lost sales from the cloud before selling again (Phase 4 drill).
3. Start the service; run `SerametRuntime.exe verify-migration` and check `alerts`.

### Replacing the hub PC

1. On the old PC (if it starts): `export-backup-key --out F` with `SERAMET_KEY_PASSPHRASE` set; keep
   the file off the PC. Without it, backups cannot be decrypted on another PC.
2. Install on the new PC as **Branch hub**, `import-backup-key --in F`, then `restore` the latest backup.
3. Enrol is not repeated (the credential is in the restored data); run `onboard` to re-check.
4. Pair the terminals again (the new hub has a new certificate).

### Branch back to the cloud

1. Cloud: `POST /api/seramet/hybrid/sync/v1/branches/{branch}/authority/revoke` with
   `forced:false` (hand-over after upload) or `forced:true` when the hub is gone.
2. Move the branch's deployment stage back to DEVELOPMENT.
3. Sales on a dead hub are recovered when its disk or backup is available: they upload and any
   conflict is held for review, never posted twice.

## Escalation

| Condition                                                 | Escalate to                                                   |
| --------------------------------------------------------- | ------------------------------------------------------------- |
| `RECONCILIATION_DISCREPANCY` or `MIGRATION_MISMATCH`      | Owner and finance, same day; branch stays or returns to cloud |
| `DATABASE_INTEGRITY`, restore needed with `--accept-loss` | Owner before restoring                                        |
| Hub lost with sales not uploaded                          | Owner; keep the disk                                          |
| Repeated `EVENTS_QUARANTINED` or open HIGH conflicts      | Seramet engineering                                           |
