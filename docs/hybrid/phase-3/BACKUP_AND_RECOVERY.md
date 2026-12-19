# Backup, restore and crash recovery

`src/local-runtime/backup.ts`, CLI in `main.ts`.

## Backups

- Taken with SQLite's **online backup API** from the live connection, never a file copy, so the
  image is a consistent set of committed transactions, including the outbound queue.
- Checked with `PRAGMA integrity_check` on the image before it counts.
- Encrypted with **AES-256-GCM** (random IV, authenticated) under a 256-bit key held in the
  secret store (DPAPI on Windows); file format `SRMBAK1`. Optional plain mode for tests only.
- Recorded in `local_backups` with size, SHA-256 and the outbound high-water mark.
- Scheduled every 60 minutes (configurable), skipped when nothing has changed since the last
  one; on demand with `POST /local/v1/backups` or `seramet-runtime backup`.
- Retention: the newest 48 (configurable). An optional mirror directory (another disk or a
  synchronised folder) receives a copy; a mirror failure is logged, not fatal.
- `seramet-runtime verify-backup FILE` decrypts and checks a backup without touching the
  database.

The backup key must itself be kept: a backup cannot be decrypted without the secret store of
the till that made it. Off-machine key escrow is a Phase 4/5 installer item (TD-PNNN-BACKUP-KEY).

## Restore (service stopped)

`seramet-runtime restore FILE [--accept-loss]`:

1. Decrypt and integrity-check the image.
2. Refuse an image from another restaurant or installation.
3. Refuse if the live database has local commits after the image (higher outbound high-water
   mark), because they have not been uploaded and would be lost; `--accept-loss` overrides this
   explicitly and the loss is recorded.
4. Replace the database, then in the restored database: move the installation to a **new record
   namespace** (so no order, bill or receipt number issued after the image can be issued again),
   write a restore fence, **suspend local authority** and **revoke all sessions**.
5. Completed transactions in the image are not replayed or re-executed: they are already in the
   image, with their outbound rows still HELD.

Tested: "restores a verified backup without reissuing numbers and without silently losing later
sales".

## Crash recovery

- Committed work is durable (WAL, `synchronous=FULL`). Uncommitted work is rolled back by SQLite.
- Start-up: stale instance lock taken over (dead process), `quick_check`, migrations in single
  transactions, PRINTING jobs → UNCERTAIN, each recorded in `local_recovery_log`.
- Tested by killing the packaged runtime with SIGKILL during 60 concurrent orders: after restart
  every acknowledged order is present, every present order is complete, upload numbering has no
  gap, and `integrity_check` passes (`local-runtime-crash.integration.test.ts`, Linux).
- Not tested: power loss on real hardware, disk-full during commit on Windows, antivirus file
  locks.
