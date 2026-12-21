# Event ingestion specification (till → cloud)

All routes are under `/api/seramet/hybrid/sync/v1/`, authenticated with the installation's
device credential (`Authorization: Bearer <credential>`, Phase 2). The credential never carries a
staff session, a database credential or a service-role key.

## Gates (every ingestion route)

In order; the first that fails answers:

| Check                                                                       | Answer                                                        |
| --------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Credential valid, not revoked, not expired                                  | 401 `CREDENTIAL_REQUIRED` / Phase 2 codes                     |
| Platform switch `HYBRID_INGEST_ENABLED="true"`                              | 403 `INGESTION_DISABLED`                                      |
| Tenant rollout policy grants `cloud-ingest` to this installation            | 403 `POLICY_DISABLED`                                         |
| Restaurant in hybrid capture (`tenant_state_read_models.event_capture = 1`) | 409 `CAPTURE_OFF`                                             |
| Rate limit `hybrid-ingest:<tenant>:<device>`, 60/min                        | 429 `RATE_LIMITED`                                            |
| Body ≤ 512 KiB; JSON; schema (`zod`, strict)                                | 413 `PAYLOAD_TOO_LARGE`, 400 `INVALID_JSON`/`INVALID_REQUEST` |

Tenant and branch are never read from the request: they come from the device row.

## `POST commands`

Request (`commandBatchSchema`):

```json
{
  "protocolVersion": 1,
  "pendingAfterBatch": 12,
  "commands": [
    {
      "commandId": "uuid",
      "uploadSequence": 41,
      "idempotencyKey": "command:…",
      "authorityEpoch": 3,
      "fencingToken": "uuid",
      "action": "settleInvoice",
      "actorId": "user-amina",
      "payload": { "…": "…" },
      "payloadHash": "sha256 hex",
      "clockAt": "2026-12-18T09:15:00.000Z",
      "committedAt": "…",
      "changes": [
        {
          "entityType": "state:bills",
          "entityId": "INV-…",
          "fingerprint": "hex|null",
          "created": false
        }
      ],
      "namespaceEpoch": 0
    }
  ]
}
```

Limits: 1–50 commands per batch, payload ≤ 64 KiB, ≤ 300 changes per command.

Per command, in upload order:

1. **Sequence.** At or below the installation's high-water: if it is the same command (id and
   hash) → its stored outcome; if the command exists under another number with the same hash →
   `DUPLICATE` alias; else stop `SEQUENCE_REUSED` with `expectedSequence`. Above high-water + 1 →
   stop `OUT_OF_ORDER`. A known command id with a different hash → 409 `COMMAND_ID_REUSED`.
2. **Integrity.** `sha256(JSON.stringify({action, payload}))` must equal `payloadHash`.
3. **Eligibility.** The action must be in the local command policy (Phase 3 list).
4. **Authority.** The epoch must exist for this branch, belong to this device, match the
   fencing-token hash, and be ACTIVE — or the upload number must be within the
   `accept_through_sequence` recorded when the epoch ended.
5. **Clock.** `clockAt` no more than 10 minutes ahead of the cloud and not before the epoch grant
   (minus 10 minutes).
6. **Dependencies.** If the command touches a record a held command created or changed, it is
   held as `BLOCKED` (`DEPENDENCY_BLOCKED`) instead of running.
7. **Actor.** The staff member must exist in the cloud, be active, employed, within their
   effective window, assigned to the branch, and hold the permission — as of now, not as cached.
8. **Replay.** `commitMutation` under the replay context (till clock, ids seeded from the command
   id, namespace derived from the device id and `namespaceEpoch`), idempotency key
   `hybrid:<device>:<idempotencyKey>`, writer = the epoch holder. The ingestion record and the
   new high-water are written in the **same** database batch as the business effect.
9. **Fingerprints.** The cloud's changed-record fingerprints must equal the till's; otherwise the
   transaction is not committed and the command is held as `BUSINESS_DIVERGENCE` with the
   differing records listed.

Response:

```json
{
  "ok": true,
  "ingestSequence": 41,
  "results": [
    { "uploadSequence": 41, "commandId": "…", "outcome": "ACCEPTED", "cloudRevision": 918 }
  ],
  "stop": { "code": "CONCURRENT_CHANGE", "message": "…", "retryAfterMs": 2000 }
}
```

Outcomes: `ACCEPTED`, `DUPLICATE`, `QUARANTINED` (with `conflictId`), `BLOCKED` (with
`conflictId`). Results before a stop are durable; the till marks them and retries the rest.

### Error classes

| Class                         | Codes                                                                     | Till behaviour                                                          |
| ----------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Retryable                     | network errors, 5xx, 429, stop `CONCURRENT_CHANGE`, `STORAGE_UNAVAILABLE` | keep HELD, back off with jitter                                         |
| Order repair                  | stop `SEQUENCE_REUSED`, `OUT_OF_ORDER`                                    | renumber from `expectedSequence`, continue                              |
| Held for review (per command) | `QUARANTINED`, `BLOCKED`                                                  | mark REJECTED locally, never delete; wait for inbox `CONFLICT_RESOLVED` |
| Permanent for the batch       | 400/413 schema, 409 `COMMAND_ID_REUSED`, 403 gates                        | stop, report in diagnostics; nothing is dropped                         |

An acknowledgement is only ever sent after the authoritative transaction committed (step 8 and
the result row are one batch).

## Other ingestion routes

| Route                         | Purpose                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `GET authority`               | Current epoch for the installation's branch; the fencing token only while undelivered.                             |
| `POST authority/confirm`      | Till proves it holds the token; the cloud erases its copy.                                                         |
| `POST authority/release`      | Handover: refused (`UPLOAD_PENDING`) unless the final upload number is already ingested.                           |
| `POST commands/delegate`      | Online-only change of a cloud-owned record under the till's epoch (see [marketplace](MARKETPLACE_INTEGRATION.md)). |
| `POST payment-references`     | References recorded offline (see [payment verification](PAYMENT_VERIFICATION.md)).                                 |
| `GET inbox`, `POST inbox/ack` | Durable messages to the till (authority changes, reference decisions, conflict decisions).                         |
| `POST reconciliation`         | Till sends its day summary; cloud compares and stores the result.                                                  |

Administration routes (staff session, full sign-in, `devices.activate`; conflicts and references
also `payments.reconcile`): `GET|POST branches/{id}/authority`, `POST branches/{id}/authority/revoke`,
`GET branches/{id}/status`, `GET conflicts`, `POST conflicts/{id}/resolve`,
`POST payment-references/{id}/decide`. There is no screen for them yet (limitation L-3).
