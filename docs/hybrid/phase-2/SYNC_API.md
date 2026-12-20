# Cloud synchronisation API v1

Base path: `/api/seramet/hybrid/sync/v1/`. Handler: `src/server/hybrid-sync-api.ts`. All
responses are JSON with `Cache-Control: private, no-store`. Errors are
`{ "ok": false, "code": "...", "message": "..." }` plus the fields listed. Protocol version:
`SYNC_PROTOCOL_VERSION` = 1 (`src/hybrid/sync-protocol.ts`).

## Installation endpoints

Authenticated only by `Authorization: Bearer ssd1.<secret>`. Browser cookies and staff sessions
are ignored here. Tenant, branch and device come from the credential's enrollment, never from
the request. Every request re-checks: enrollment active, hardware device trusted and active,
restaurant and branch active, rollout policy requests `cloud-sync` for that branch and device,
credential not expired. Rate limit: 120 requests per minute per installation (`429 RATE_LIMITED`).

| Method and path                  | Body                                                                   | Result                                                                                                                                                                                                                                                                                                                     |
| -------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET status`                     | none                                                                   | checkpoint, head, lag, oldest retained position, capture state, `configurationRevision`, credential version and expiry with `rotationRecommended` (under 14 days), unresolved failures (up to 50).                                                                                                                         |
| `GET events?after=&limit=&idle=` | none                                                                   | Events after `after` (default: checkpoint) visible to the branch (its own and restaurant-wide), `limit` 1–500 (default 200), page also cut at 256 KiB. Returns `events`, `hasMore`, `nextCursor`, `head`, `pollAfterMs`.                                                                                                   |
| `POST ack`                       | `{ checkpoint, failures?: [{sequence, code}], resolved?: [sequence] }` | Checkpoint moves forward only (a repeated or older ack is harmless). Failures (up to 50, upper-case codes only, no free text) are scheduled for retry with backoff; the fifth failure of an event quarantines it. `resolved` closes retrying failures the installation later applied. Returns `checkpoint`, `quarantined`. |
| `POST replay`                    | `{ fromSequence }`                                                     | Moves the checkpoint back to `fromSequence - 1` if still retained. Audited. No business command runs.                                                                                                                                                                                                                      |
| `POST resync`                    | none                                                                   | Sets the checkpoint to the head; returns `snapshotRequired: true`. Audited.                                                                                                                                                                                                                                                |
| `POST credentials/rotate`        | none                                                                   | Returns a new credential. The old one keeps working until the new one is first used; that first use completes the rotation (audited).                                                                                                                                                                                      |

### Cursor rules

| Condition                                                 | Response                                            |
| --------------------------------------------------------- | --------------------------------------------------- |
| `after` equals the head                                   | `200`, empty page, `nextCursor = after`             |
| `after` greater than the head                             | `409 CURSOR_AHEAD` with `head`                      |
| Positions after `after` were already removed by retention | `410 RESYNC_REQUIRED` with `head`, `oldestRetained` |
| Otherwise                                                 | `200` page                                          |

`nextCursor` is the last served position when the page stopped early, otherwise the larger of
the last served position and the head read at authentication. Every position up to that head
was committed before the read, so moving the cursor there skips nothing (positions belonging to
other branches are simply not served).

### Polling

`pollAfterMs` is `0` while `hasMore`, 5 s after a page with events, and `5 s × 2^idle` capped at
5 minutes when the installation passes its count of consecutive empty polls as `idle` (0–1000).
An idle branch therefore costs about a dozen requests an hour.

### Failure reporting and quarantine

`sync_event_failures` keeps attempts per installation and event. Retry time is exponential with
full jitter (`retryDelayMs`: 1 s base, 15 min cap). At the fifth attempt the event is
`QUARANTINED` and logged; it stays retained (and keeps every later event retained) until a
manager resolves it.

## Management endpoints

Authenticated by the normal staff session. Require full authentication (not a PIN session), no
pending credential change, and `device.activate`. Branch-scoped managers see and act only on
installations of their branches. Rate limit: 30 requests per minute per user.

| Method and path                      | Body                                                                                 | Result                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST devices`                       | `{ hardwareDeviceId, registrationKey (16–200 chars), protocolVersion, appVersion? }` | `201` with `deviceId`, `branchId`, one-time `credential`, `credentialExpiresAt`, `initialCheckpoint`, `snapshotRequired`. Retrying the same key for the same device before the installation first connects returns `200` with a re-issued credential (`replayed: true`); other reuse is `409 REGISTRATION_KEY_REUSED`. A second active installation on one device is `409 ALREADY_ENROLLED`. |
| `GET devices`                        | none                                                                                 | Installations with checkpoint, lag, last seen, credential version and expiry, failure counts.                                                                                                                                                                                                                                                                                                |
| `GET monitor`                        | none                                                                                 | As above plus stream head, capture state, oldest retained position, oldest unacknowledged event time.                                                                                                                                                                                                                                                                                        |
| `POST devices/{id}/revoke`           | `{ reason }`                                                                         | Revokes; capture switches off when no active installation remains. Audited.                                                                                                                                                                                                                                                                                                                  |
| `POST devices/{id}/failures/resolve` | `{ sequences: [...] }`                                                               | Marks failures resolved so retention can release them. Audited.                                                                                                                                                                                                                                                                                                                              |

Revoking the underlying hardware device through the existing device revocation also revokes its
installation in the same batch.

## Not in v1

- Local-to-cloud command submission. `localCommandEnvelopeSchema` in `sync-protocol.ts` is the
  documented contract for Phase 4+; no endpoint accepts it, so offline financial writes stay
  impossible.
- Projection snapshots. `resync` returns `snapshotRequired: true`; Phase 3 adds scoped snapshot
  endpoints.
- Conditional requests (`ETag` / `304`): an empty page is about 200 bytes and needs the same
  authentication read, so a 304 would save nothing measurable.
- Explicit response compression: Cloudflare compresses JSON at the edge for clients that send
  `Accept-Encoding`; Worker-side compression would spend CPU for no gain. Not measured here.
