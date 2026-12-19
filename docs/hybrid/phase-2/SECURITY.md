# Installation identity and security model

## Identity

An installation is one enrolled copy of the future local Seramet software on one trusted
hardware device. It is represented by a `sync_devices` row bound to:

- one restaurant (`tenant_id`), one branch (the hardware device's branch at enrollment) and one
  `hardware_devices` row that is `trust_status = ACTIVE`, `lifecycle_state = ACTIVE`, not revoked;
- one credential: 32 random bytes, base64url, prefixed `ssd1.` (so secret scanners can find a
  leaked one). Only its SHA-256 is stored. A high-entropy random secret needs no slow hash;
- a credential version, issue time and expiry (default 90 days, `HYBRID_SYNC_CREDENTIAL_DAYS`,
  bounded 1–365);
- the protocol and app version the installation reported.

Enrollment requires a staff session with full authentication, no pending credential change,
`device.activate`, authority over the device's branch, an active branch, and the Phase 1 rollout
policy requesting `cloud-sync` for that restaurant, branch and device. The response shows the
credential once.

## What the credential can do

Only the installation endpoints of the sync API: read its branch's and restaurant-wide events,
move its own checkpoint, report failures, rotate its own credential. It cannot call any other
Seramet API (they ignore it), change business data, enroll devices or read another branch or
restaurant. No database, Supabase service-role, Hyperdrive or administrative credential is ever
issued to an installation.

## Checks on every request

One query (`authenticateSyncDevice`) joins the enrollment, hardware device, restaurant, branch,
rollout policy and stream head. Refusals: unknown credential `401 CREDENTIAL_INVALID`, expired
`401 CREDENTIAL_EXPIRED`, revoked `403 DEVICE_REVOKED`, hardware no longer trusted
`403 DEVICE_NOT_TRUSTED`, branch or restaurant inactive `403 BRANCH_INACTIVE`, policy off
`403 POLICY_DISABLED`, invalid stored policy `503 ROLLOUT_POLICY_INVALID`. Rejections are logged
as structured lines without the credential.

## Rotation and revocation

- **Rotation** is two-phase: the installation asks for a new credential, the server stores its
  hash as pending, the old credential keeps working until the new one is first used, and that
  first use promotes it (version + 1, new expiry, audit). A lost response therefore never locks
  an installation out. Asking again replaces the pending credential.
- **Enrollment retry** with the same registration key re-issues the credential only while the
  installation has never connected; afterwards the key is spent.
- **Revocation** by a manager, or revocation of the hardware device, takes effect on the next
  request. Switching the rollout policy off refuses every installation of that scope immediately.

## Threats and controls

| Threat                                   | Control                                                                                                       | Test (`hybrid-sync-api.test.ts`)                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Cross-tenant read                        | Tenant taken from the enrollment; every query filtered by it; client tenant ids not accepted (strict bodies)  | "isolates restaurants and branches…"                                 |
| Cross-branch read                        | Events filtered to the enrollment's branch plus restaurant-wide records                                       | same                                                                 |
| Enrolling another restaurant's device    | Device looked up within the manager's own restaurant                                                          | same (404)                                                           |
| Unauthorised enrollment                  | Full auth, `device.activate`, branch authority, rollout policy                                                | "refuses registration unless…"                                       |
| Browser session or cookie used as device | Installation endpoints accept only the bearer credential                                                      | "isolates…" (cookie → 401)                                           |
| Stolen credential                        | Revocation, rollout switch-off, expiry, rotation; read-only scope                                             | "rotates credentials…", "revokes the sync enrollment…"               |
| Event tampering in storage               | Immutable trigger; payload hash verified before serving; failing event is never served                        | "never serves a stored event that fails its integrity check"         |
| Replay attack                            | Replay only moves the caller's own checkpoint and re-reads notifications; no command executes                 | "replays retained events without repeating any business transaction" |
| Checkpoint manipulation                  | Ack cannot pass the head and never moves back; replay limited to retained positions                           | "serves events in bounded pages…", "replays…"                        |
| Idempotency key reuse for another action | Registration key bound to its device; commit keys bound to request hash and actor (existing)                  | "makes registration retry-safe…", "commits each changed record…"     |
| Resource abuse                           | Per-installation and per-user rate limits; bounded pages, bodies and failure lists                            | "serves events in bounded pages…" (limit 501 → 400)                  |
| Sensitive data in events or logs         | Payload schema is strict (no record contents); error codes restricted to upper-case tokens; logs omit secrets | `domain-events.test.ts`, `sync-protocol.test.ts`                     |

Not yet verified: behaviour under the PostgreSQL runtime role with RLS (tests run as the
database owner; TD-356-pg-runtime-role applies equally here), and an external penetration test.
