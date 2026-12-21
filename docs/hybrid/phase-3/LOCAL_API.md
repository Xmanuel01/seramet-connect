# Local API (v1)

`src/local-runtime/http-server.ts`. Base URL `http://127.0.0.1:47821/local/v1/` (host and port
from the runtime configuration; the host can only be `127.0.0.1` or `::1`). Every response is JSON
with `cache-control: no-store` and `x-content-type-options: nosniff`. Errors are
`{ ok: false, code, message }` with an upper-case code.

## Request rules

| Rule                            | Behaviour                                                                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Loopback only                   | The server binds the loopback address; the configuration schema rejects any other host.                                                                                                          |
| DNS-rebinding defence           | `Host` must be `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`; otherwise **421**.                                                                                                      |
| Origin allowlist (CSRF)         | A request with an `Origin` not in `allowedOrigins` (default `https://pos.seramet.co.ke`) gets **403 ORIGIN_NOT_ALLOWED**. A browser POST without an origin is refused (**403 ORIGIN_REQUIRED**). |
| CORS and Private Network Access | Preflight answers only allowed origins, methods GET/POST, and `access-control-allow-private-network: true`.                                                                                      |
| JSON only                       | POST bodies must be `application/json` (**415** otherwise), so a cross-site form cannot post.                                                                                                    |
| Size limit                      | 64 KiB request body (**413**).                                                                                                                                                                   |
| Authentication                  | `Authorization: Bearer <session token>` from `auth/pin`. Only a keyed hash of the token is stored.                                                                                               |
| Idempotency                     | `transactions/mutate` requires `idempotencyKey` (8–200 of `A-Za-z0-9:_-`). A repeat returns the stored result with `duplicate: true`; the same key with a different body is refused.             |
| Timeouts                        | Server request timeout 30 s, headers 10 s, keep-alive 5 s.                                                                                                                                       |
| Versioning                      | Breaking changes get `/local/v2`. `GET health` reports `apiVersion`.                                                                                                                             |

## Routes

| Route                                    | Auth                                        | Purpose                                                                                                                                                                                                                                          |
| ---------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET health`                             | none                                        | Version, API version, installation state, authority mode, database state.                                                                                                                                                                        |
| `POST installation/enroll`               | none, only before READY                     | Stores the installation credential (`ssd1.` format) in the secret store. Refused once READY or if a credential exists without `replace`.                                                                                                         |
| `POST installation/bootstrap`            | none, only before READY                     | Runs or resumes the branch bootstrap. Refused once READY.                                                                                                                                                                                        |
| `GET auth/staff`                         | none                                        | Names of the branch's active staff who have a PIN, for the PIN pad (no contact details).                                                                                                                                                         |
| `POST auth/pin`                          | none (throttled)                            | `{ userId, pin }` → session token, expiry and the person's permissions.                                                                                                                                                                          |
| `POST auth/sign-out`, `GET auth/session` | session                                     | End the session; read the signed-in person.                                                                                                                                                                                                      |
| `GET menu`                               | session + `orders.create` or `kitchen.view` | The branch menu, built by the same function as the cloud's `/api/seramet/menu/catalog`.                                                                                                                                                          |
| `GET transactions`                       | session + order access                      | The branch working state and revision, same shape as the cloud's `GET /api/seramet/transactions`.                                                                                                                                                |
| `POST transactions/mutate`               | session + the action's own permission       | `{ action, payload, idempotencyKey, expectedRevision? }`: same contract as the cloud's `POST /api/seramet/transactions/mutate`. Only actions in the [offline policy](OFFLINE_OPERATIONS.md). Response adds `localSequence` and `authorityEpoch`. |
| `POST payments/references`               | session + `payments.collect`                | Records an M-Pesa or card reference as MANUALLY_RECORDED_UNVERIFIED; never settles a bill.                                                                                                                                                       |
| `GET inventory/availability`             | session + order access                      | Stock positions held locally.                                                                                                                                                                                                                    |
| `GET kitchen/tickets`                    | session + order access                      | Open kitchen and bar tickets for the KDS.                                                                                                                                                                                                        |
| `GET printers`, `GET print/jobs`         | session                                     | Printer configuration and the local print queue.                                                                                                                                                                                                 |
| `POST print/receipt`                     | `invoices.manage`                           | Queue a receipt print; a second print needs a reason and is marked as a reprint.                                                                                                                                                                 |
| `POST print/retry`                       | `settings.branch.manage`                    | Review an UNCERTAIN or FAILED job and send it again.                                                                                                                                                                                             |
| `GET sync/status`                        | session                                     | Inbound checkpoint, cloud head, backoff, held outbound count.                                                                                                                                                                                    |
| `GET diagnostics`                        | `settings.branch.manage`                    | [Diagnostics](DIAGNOSTICS.md).                                                                                                                                                                                                                   |
| `POST authority/grant`                   | `device.activate`                           | Open a LOCAL_AUTHORITY epoch with a reason (refused in production).                                                                                                                                                                              |
| `POST authority/suspend`                 | `settings.branch.manage`                    | Suspend local writes with a reason.                                                                                                                                                                                                              |
| `GET backups`, `POST backups`            | `settings.branch.manage`                    | List backups; take a verified backup now.                                                                                                                                                                                                        |
| `GET events`                             | session                                     | Server-sent events: `hello`, then a notification per local commit and print change, so screens refresh without polling.                                                                                                                          |

Paths outside `/local/v1/` serve static files from `staticDirectory` when configured (foundation
for local asset hosting, not yet used by the POS; see [limitations](CERTIFICATION.md#known-limitations)).

## Tests

`src/local-runtime/local-runtime-api.integration.test.ts`: foreign host (421), foreign origin
(403), allowed origin and preflight, form post (415), missing and invalid session (401),
oversized body (413), full offline trading through the API, idempotent replay, printing,
reprint rules, authority changes visible through the API.
