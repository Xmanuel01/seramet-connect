# Offline authentication

`src/local-runtime/auth.ts`, tests in `local-runtime-recovery.integration.test.ts` ("offline
sign-in") and the API test.

## Sign-in

1. The PIN pad lists the branch's active staff who have a PIN (`GET auth/staff`, names only).
2. `POST auth/pin { userId, pin }`. The runtime checks, in order: installation-wide throttle
   (30 failures in 10 minutes), per-person throttle (5 failures → locked for 15 minutes, both
   configurable), that the person is active and assigned to **this** branch, the PIN against the
   cloud's PBKDF2 verifier with the cloud's own `verifyPin`, that the PIN is not temporary or
   due for change (that needs the cloud), and that the person's access was confirmed by the
   cloud within the **offline authorisation period** (72 h by default, at most 7 days).
3. Unknown person, inactive person and wrong PIN all return the same `401 SIGN_IN_FAILED` and
   count as a failure, so the endpoint does not reveal who exists. Every attempt is written to
   `local_audit_log`.
4. Success returns a random 256-bit token. Only `SHA-256(pepper ‖ token)` is stored
   (`local_sessions`); the pepper is a per-installation secret in the secret store. Sessions
   last 12 hours (configurable, at most 24) with a 30-minute idle limit.

No PIN, password or reversible secret is stored. The PIN verifiers are the cloud's own PBKDF2
records (downloaded at bootstrap); the bootstrap never downloads plaintext.

## Permissions offline

The person's roles and permissions come from the downloaded `roles`, `role_permissions` and
`user_roles`, with the same permission codes as the cloud. Each command is authorised with the
cloud's `authorizeSerametMutation` and branch checks. A session is refused once the person's
offline authorisation period has passed, even if the session itself has not expired.

## Freshness and revocation

- **Confirmation**: every successful configuration refresh (sync with the cloud) renews
  `local_staff_authorisation.verified_at` for everyone the cloud still lists for the branch.
- **Revocation**: when the cloud removes a person, deactivates them or changes their roles, the
  next configuration refresh removes or updates the local copy and **revokes their local
  sessions immediately** (tested: "removes staff the cloud removed and signs them out").
- **Offline**: a revoked person can keep using the till for at most the offline authorisation
  period after the last successful refresh. This is the accepted risk of offline sign-in and is
  why the period is bounded and configurable.
- **Sensitive steps** (cancel or void, drawer movements and shift close, refund approval and
  pay-out, wastage and breakage approval) require the person's access to have been confirmed
  online within the last **12 hours** (`403 ONLINE_VERIFICATION_REQUIRED`, tested).

## Not in Phase 3

Password sign-in, owners without a `user_branches` assignment (they cannot sign in offline),
biometric sign-in, manager override PINs on another person's session.
