# Controlled activation and rollback

Nothing in this branch is active anywhere. Activation needs every switch below, in order, and the
owner's explicit approval per restaurant. Existing restaurants are unaffected by default.

## Switches

| Level            | Switch                                                                                        | Default                                                             |
| ---------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Platform         | Worker env `HYBRID_INGEST_ENABLED`                                                            | unset = on; `"false"` = 403 `INGESTION_DISABLED` (since 2026-12-28) |
| Business         | tenant rollout policy (Phase 1 contract) with `cloud-sync` and `cloud-ingest`                 | no rules = denied                                                   |
| Branch / device  | rollout rule entries may name `branchId` and `deviceId`; an explicit denial at any scope wins | —                                                                   |
| Branch authority | a manager grants the branch to one enrolled till (reason, expected epoch)                     | CLOUD                                                               |
| Till             | runtime `environment` must not be `production` until Phase 5 lifts the guard                  | refused in production                                               |

Feature flags never bypass integrity checks: every command is still replayed, fenced and
fingerprinted, and closing is still blocked by pending work.

## Activation (staging only, until Phase 5)

1. Apply migration 0048 to the staging database (schema 48). Production stays untouched.
2. Deploy the Worker on staging without `HYBRID_INGEST_ENABLED="false"`.
3. Turn on capture and set the tenant policy (`cloud-sync`, `cloud-ingest`) for one test tenant.
4. Enrol a till (Phase 3), bootstrap, then grant the branch from the API.
5. Watch `GET branches/{id}/status`.

## Returning a hybrid branch to cloud-only (no transaction lost)

1. **Handover**: `POST branches/{id}/authority/revoke {forced:false, expectedEpoch, reason}`.
   The till stops new sales, uploads everything, then releases; the cloud refuses the release
   while anything is unsent (`UPLOAD_PENDING`).
2. Resolve every held command (retry or dismiss with reason).
3. Reconcile each business date the till traded; close days only when there are no blockers.
4. Remove `cloud-ingest` from the policy (and then `cloud-sync` if the till is retired).

If the till cannot be reached: forced revocation (`forced:true`), accept that any later sales it
recorded arrive as held conflicts, and decide them after it reconnects. Never delete a till's
database before its queue is empty.

## Rolling back the code

- **Disable**: set `HYBRID_INGEST_ENABLED="false"` → every ingestion route answers 403; the cloud
  writer guard applies only to restaurants with capture on; returning their branches to CLOUD
  (above) removes it in effect.
- **Revert the deployment**: the previous Worker ignores the new tables. Migration 0048 is
  additive; leaving the tables in place is safe. Dropping them would lose the review trail and is
  not recommended once any till has uploaded.
- **Till**: local schema 2 is additive; a Phase 3 build cannot open it (schema version check), so
  roll a till back by restoring its pre-upgrade backup only after its queue is empty.
