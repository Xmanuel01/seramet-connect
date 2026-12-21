# Migrating an existing restaurant onto the hybrid runtime

Status: implemented and tested in this branch (PR for Phase 6). Nothing here has run against a
production restaurant; production use needs the steps in [progressive deployment](PROGRESSIVE_DEPLOYMENT.md).

## What moves, and how

An existing cloud restaurant keeps its business, branches, users and history. Nothing is
recreated or re-entered. The branch hub downloads the branch's own data with the Phase 3
bootstrap (`src/local-runtime/bootstrap.ts`):

| Data (directive §2)                                                                    | Where it comes from                                          | Notes                                                    |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------- |
| Business and branch configuration, tax configuration, payment methods, order channels  | snapshot tables (`src/hybrid/snapshot-contract.ts`)          | scoped to the enrolled branch                            |
| Users, roles, permissions, staff PIN credentials                                       | snapshot tables (branch staff only, no contact details)      | PIN hashes only                                          |
| Products, menus, modifiers, recipes, inventory items and branch balances               | snapshot tables                                              |                                                          |
| Orders, bills, invoices, payments, refunds, drawers (open and recent: the working set) | `authoritative_records` working set (48 h + every open item) | records keep the cloud's ids, versions and JSON verbatim |
| Printer configuration                                                                  | `hardware_devices.payload_json.printing`                     |                                                          |
| Historical transactions, financial reports, audit records, marketplace connections     | stay in the cloud, unchanged                                 | reports and history are read from the cloud as today     |
| Suppliers, customers                                                                   | stay in the cloud (not needed to sell offline)               | see [risks](RISKS_AND_BLOCKERS.md) R-6                   |

## Guarantees and how they are enforced

| Requirement                                   | Mechanism                                                                                                                           | Evidence                                                              |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Historical financial records remain unchanged | The migration client is read-only in code: `readOnlyCloud` refuses any non-GET request (`MigrationGuardError`)                      | test "refuses any write"; history hash equal before/after             |
| No duplicate transactions or stock movements  | The migration posts nothing; verification also requires 0 commands ingested for the installation and 0 commands recorded on the hub | test "moves a trading restaurant…" (commit and movement counts equal) |
| Resumable                                     | Page-by-page download, one transaction per page with its cursor (`local_bootstrap_progress`); waits out 429/503 (`patientCloud`)    | test "resumes an interrupted download…"; rate-limit unit test         |
| Checkpoints                                   | Per-table cursors; onboarding steps recorded in `local_onboarding_steps`; verification runs in `local_migration_verifications`      | onboarding test                                                       |
| Record counts verified                        | Scoped count per table, cloud vs hub, plus a digest of the sorted primary keys (a missing and an extra row cannot cancel out)       | test "finds a swapped row…"                                           |
| Financial balances verified                   | Working-set digest over key, version and stored payload, and money totals per record type and field in minor units                  | test "finds a payment whose amount differs…" (KES 100.00 off)         |
| Failure blocks activation                     | Readiness check `MIGRATION_VERIFIED`; authority (local grant or cloud lease) is refused until it passes                             | same test: `grant` throws "not verified"                              |

## The verification protocol

1. The hub asks `GET /api/seramet/hybrid/sync/v1/snapshot/verification?asOf=<now>` (device
   credential; `asOf` must be within 15 minutes of the cloud clock). The cloud reads, in one
   transaction, its stream head, the evidence for the installation's scope at `asOf`, and the
   number of this installation's ingested commands.
2. The restaurant keeps trading in the cloud during migration. If the hub has not yet applied
   the cloud's head, it runs a sync pass and asks again (up to 5 rounds). Evidence is compared
   only when the hub's checkpoint equals the cloud head before and after the local read.
3. The hub computes the same evidence with the same code (`collectMigrationVerification`) on its
   SQLite copy at the same `asOf`, compares, and stores the result.
4. Audit records (`state:auditEvents`, `payments:auditEvents`) are outside the evidence: each
   side appends its own and they are deliberately not replicated (`unpublishedEntityTypes`).

Keys and lines are sorted in code (code-point order), never by the database, because Postgres
and SQLite collate text differently. Payloads are compared as stored text, so the digest does
not depend on either database's number or date formatting.

## Running it

- Automatically: the hub's `installation/bootstrap` (and the installer's onboarding) verifies
  right after the download; a failure is recorded and blocks authority, and the data stays for
  review.
- On demand: `SerametRuntime.exe verify-migration` (asks the running service, or runs itself
  when the service is stopped), or `POST /local/v1/installation/verify-migration` on the hub.
- Result: `GET /local/v1/installation/onboarding` (`migration`), hub diagnostics (`migration`,
  alert `MIGRATION_MISMATCH`).

## Limits

- The working set read by one verification is bounded at 50,000 records
  (`MIGRATION_VERIFICATION_MAX_RECORDS`); a larger branch gets `WORKING_SET_TOO_LARGE` (413).
  Production's largest tenant today holds 1,875 records in total (read-only check, 20 Dec 2026).
- The Postgres path of the verification query is compiled by the same adapter as the snapshot
  reads but has not been run against Postgres here (TD-P6-POSTGRES-VERIFY).
