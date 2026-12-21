# Remote management

Managers keep using Seramet in the cloud from phones and computers. Phase 4 gave the cloud
branch status with freshness (`GET .../branches/{id}/status`: per-device ONLINE/STALE/OFFLINE,
last seen, last upload, pending upload as last reported with its timestamp, and whether reports
are complete). Phase 5 adds commands.

## Commands (migration 0049)

`POST /api/seramet/hybrid/sync/v1/branches/{branchId}/commands`
`{ deviceId, kind, reason, ttlMinutes?, terminalId? }` — full staff sign-in with `devices.activate`,
branch scope enforced, rate-limited like other admin routes.
`GET .../branches/{branchId}/commands?limit=50` — newest first, with status, result code and
result detail.

| Kind                         | On the hub                                                                       | Result code                                       |
| ---------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------- |
| REMOTE_SYNC_NOW              | inbound synchronisation pass                                                     | SYNCHRONISED (inbound checkpoint, pending upload) |
| REMOTE_BACKUP_NOW            | verified, encrypted backup                                                       | BACKUP_CREATED (file, size, SHA-256)              |
| REMOTE_INTEGRITY_CHECK       | full SQLite integrity check                                                      | INTEGRITY_OK / INTEGRITY_FAILED                   |
| REMOTE_SUSPEND_LOCAL_SELLING | stops local selling at once (authority SUSPENDED); recorded sales still upload   | LOCAL_SELLING_SUSPENDED                           |
| REMOTE_REPORT_STATUS         | authority, readiness, last sync and upload, pending upload, last backup, devices | STATUS_REPORTED                                   |
| REMOTE_REVOKE_TERMINAL       | removes a branch device and its sessions                                         | TERMINAL_REVOKED                                  |

No command records, edits or deletes a sale, payment or stock movement.

## Delivery and acknowledgement

Commands ride the Phase 4 device inbox: ordered per device, read on the hub's next upload pass
(no new polling), applied once (`local_inbox_applied`), and acknowledged with `result_code` and a
bounded `result_detail_json` (flat, ≤ 4 KiB). The hub stores each outcome in
`local_remote_commands` before acknowledging, so a lost acknowledgement re-sends the same result
instead of running the command again (tested: re-delivery created no second backup). A command
that reaches the hub after `expires_at` (default 60 minutes, at most 24 h) is refused with
COMMAND_EXPIRED rather than run late. Both sides audit: the inbox row (who, why, when, result) and
`local_audit_log` on the hub.

## Authority and cloud fallback

One writer per branch is Phase 4's epoch model: the cloud refuses cloud writes for a branch a
till holds (`HYBRID_WRITER_FENCED`) and a till refuses local writes without a current epoch.
Phase 5 keeps this. Controlled cloud fallback is Phase 4's handover (planned) or forced revocation
(hub unreachable; the hub's later sales arrive held for review, KI-P4-FORCED-REVOKE-REVIEW).
Simultaneous local and cloud authority cannot both write a branch's transactions.

## Not done

No screens for these routes yet (KI-P4-NO-MANAGER-UI); the dashboards do not show freshness yet.
