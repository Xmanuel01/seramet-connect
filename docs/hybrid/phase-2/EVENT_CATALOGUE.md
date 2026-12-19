# Domain event catalogue, schema and versioning

Source of truth: `src/hybrid/domain-events.ts`. The test `src/hybrid/domain-events.test.ts`
fails if a transaction collection is persisted without a contract here, or if a contract names
a collection that does not exist.

## How events are produced

Seramet's POS, payments, finance, kitchen-ticket, inventory-state and workforce records are
all written by one authoritative commit path (`persistState`). That path already computes, for
each record, whether it is new, changed or removed. Phase 2 turns each such change into exactly
one event, inside the same database transaction:

| Change                                 | Event type suffix | Payload                                                            |
| -------------------------------------- | ----------------- | ------------------------------------------------------------------ |
| Record did not exist before the commit | `.created`        | `change`, `status`, `businessDate`, `recordHash`                   |
| Stored status differs                  | `.status_changed` | `change`, `status`, `previousStatus`, `businessDate`, `recordHash` |
| Stored content differs, same status    | `.updated`        | `change`, `status`, `businessDate`, `recordHash`                   |
| Record removed by the commit           | `.removed`        | `change`, `businessDate`                                           |
| Stored content identical               | none              |                                                                    |

Because the event comes from the stored change rather than from each feature's code, a
business action cannot publish its event twice, cannot publish an event its transaction did
not commit, and cannot be added later without an event (the catalogue test fails closed, and
at runtime an uncatalogued record type makes the commit fail instead of silently dropping the
event; capture-enabled restaurants only).

## Envelope (schema version 1)

| Field              | Meaning                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| `sequence`         | Position in the restaurant's stream: positive, strictly increasing, gap-free across all branches.       |
| `id`               | UUID v4, globally unique event identifier.                                                              |
| `type`             | `<module>.<aggregate>.<change>`, for example `pos.order.status_changed`.                                |
| `schemaVersion`    | Contract version of envelope and payload. Currently 1.                                                  |
| `aggregateType`    | `<module>.<aggregate>`, stable, never renamed.                                                          |
| `aggregateId`      | The record id (`authoritative_records.entity_id`).                                                      |
| `aggregateVersion` | The record's `authoritative_records.version` after the commit (1 on create; unchanged on removal).      |
| `branchId`         | The record's branch, or null for restaurant-wide records (for example inventory items, recipes).        |
| `commitRevision`   | The tenant revision of the commit (`mutation_commits.new_revision`). All events of one commit share it. |
| `command`          | The mutation action (for example `upsertOrderDraft`, `closeCashDrawer`).                                |
| `correlationId`    | The request correlation id of the commit.                                                               |
| `causationId`      | The commit's idempotency key, linking the event to the command that caused it.                          |
| `occurredAt`       | Commit timestamp (UTC ISO). Informational only: ordering is by `sequence`, never by time.               |
| `payload`          | Minimal JSON described above. Strict: no other keys.                                                    |
| `payloadHash`      | SHA-256 of the stored payload text. Checked before every event is served.                               |

Stored but not served: `actor_id` and `device_id` (kept for audit correlation; installations
do not need staff identities in the stream).

### Minimal payloads

Events never copy a record's contents: no amounts, customer names or phone numbers, payment
references, card or M-Pesa details, credentials or free text. `recordHash` is the SHA-256 of
the record exactly as committed, so a consumer that later reads the record can prove it holds
the version the event describes. Phase 3 projections read the records themselves through
scoped endpoints.

### Versioning rules

- Adding an optional payload key or a new aggregate is backward compatible within a schema
  version only if consumers ignore unknown event types; protocol v1 consumers must.
- Removing or renaming a field, changing a field's meaning, or renaming an aggregate requires
  `schemaVersion` 2, served side by side until every enrolled installation reports a protocol
  version that understands it (`sync_devices.protocol_version`).
- Event types are never reused for a different meaning.

## Catalogue

| Persisted collection              | Aggregate type                    | Owning module             |
| --------------------------------- | --------------------------------- | ------------------------- |
| `state:orders`                    | `pos.order`                       | POS and order management  |
| `state:bills`                     | `finance.invoice`                 | Finance and accounting    |
| `state:paymentIntents`            | `payments.intent`                 | Payments                  |
| `state:payments`                  | `payments.payment`                | Payments                  |
| `state:receipts`                  | `finance.receipt`                 | Finance and accounting    |
| `state:marketplaceReceivables`    | `marketplace.receivable`          | Delivery and marketplace  |
| `state:marketplaceCharges`        | `marketplace.charge`              | Delivery and marketplace  |
| `state:productionAmendments`      | `kitchen.production_amendment`    | Kitchen and bar           |
| `state:kitchenPrintObligations`   | `kitchen.ticket`                  | Kitchen and bar           |
| `state:externalTransactions`      | `payments.external_transaction`   | Payments                  |
| `state:reconciliationMatches`     | `payments.reconciliation_match`   | Payments                  |
| `state:journalEntries`            | `finance.journal_entry`           | Finance and accounting    |
| `state:cashDrawers`               | `payments.cash_drawer`            | Payments                  |
| `state:refunds`                   | `payments.refund_request`         | Payments                  |
| `state:inventory`                 | `inventory.item`                  | Inventory and procurement |
| `state:recipes`                   | `kitchen.recipe`                  | Kitchen and bar           |
| `state:stockMovements`            | `inventory.stock_movement`        | Inventory and procurement |
| `state:purchaseOrders`            | `procurement.purchase_order`      | Inventory and procurement |
| `state:wastageRecords`            | `inventory.wastage`               | Inventory and procurement |
| `state:breakageRecords`           | `inventory.breakage`              | Inventory and procurement |
| `state:employees`                 | `workforce.employee`              | Workforce                 |
| `state:attendanceRecords`         | `workforce.attendance`            | Workforce                 |
| `state:costControlSnapshots`      | `finance.cost_control_snapshot`   | Finance and accounting    |
| `payments:accounts`               | `payments.account`                | Payments                  |
| `payments:intents`                | `payments.collection_intent`      | Payments                  |
| `payments:transactions`           | `payments.transaction`            | Payments                  |
| `payments:allocations`            | `payments.allocation`             | Payments                  |
| `payments:collections`            | `payments.collection`             | Payments                  |
| `payments:drawerSessions`         | `payments.drawer_session`         | Payments                  |
| `payments:cashMovements`          | `payments.cash_movement`          | Payments                  |
| `payments:bankTransactions`       | `payments.bank_transaction`       | Payments                  |
| `payments:settlementBatches`      | `payments.settlement_batch`       | Payments                  |
| `payments:settlementLines`        | `payments.settlement_line`        | Payments                  |
| `payments:reconciliationSessions` | `payments.reconciliation_session` | Payments                  |
| `payments:reconciliationRules`    | `payments.reconciliation_rule`    | Payments                  |
| `payments:matches`                | `payments.match`                  | Payments                  |
| `payments:exceptions`             | `payments.exception`              | Payments                  |
| `payments:custodyObligations`     | `delivery.custody_obligation`     | Delivery and marketplace  |
| `payments:custodyMovements`       | `delivery.custody_movement`       | Delivery and marketplace  |
| `payments:refunds`                | `payments.refund`                 | Payments                  |
| `payments:disputes`               | `payments.dispute`                | Payments                  |
| `payments:journals`               | `finance.payment_journal`         | Finance and accounting    |
| `payments:dayCloses`              | `finance.day_close`               | Finance and accounting    |
| `payments:closingPolicies`        | `finance.closing_policy`          | Finance and accounting    |
| `payments:storedValueAccounts`    | `payments.stored_value_account`   | Payments                  |
| `payments:customerAccounts`       | `finance.customer_account`        | Finance and accounting    |
| `payments:customerAccountEntries` | `finance.customer_account_entry`  | Finance and accounting    |
| `payments:fraudFlags`             | `payments.fraud_flag`             | Payments                  |

Not published: `state:root` (no business content) and `state:auditEvents` /
`payments:auditEvents` (the same commit already writes `audit_events`).

## Mapping the directive's business operations

"Covered" means a real committed record change produces the event today. "Not covered" means
the operation is stored outside the authoritative transaction commit, so an atomic event would
require changing that module's own write path; it is recorded for Phase 3 instead of being
emitted non-atomically (see TD-366-EVENT-COVERAGE in `docs/TECHNICAL_DEBT.md`).

| Directive operation                                                                    | Event (status in payload)                                                                                                        | State                                                         |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Order creation                                                                         | `pos.order.created`                                                                                                              | Covered                                                       |
| Order holding / restoration                                                            | `pos.order.status_changed` to / from `HELD`                                                                                      | Covered                                                       |
| Order modification                                                                     | `pos.order.updated`                                                                                                              | Covered                                                       |
| Order confirmation, status transitions                                                 | `pos.order.status_changed` (`OPEN`, `SENT_TO_KITCHEN`, `IN_PROGRESS`, `READY`, `SERVED`, …)                                      | Covered                                                       |
| Order cancellation / completion                                                        | `pos.order.status_changed` to `CANCELLED` / `PAID`                                                                               | Covered                                                       |
| Order item replacement                                                                 | `kitchen.production_amendment.created` plus `pos.order.updated`                                                                  | Covered                                                       |
| Order dispatch, rider assignment, delivery status                                      | `pos.order.updated` (delivery state lives inside the order record)                                                               | Covered, no sub-status in payload                             |
| Payment initiation / confirmation / failure                                            | `payments.intent.*`, `payments.collection_intent.*`, `payments.transaction.status_changed` (`CONFIRMED`, `FAILED`, …)            | Covered                                                       |
| Partial payments                                                                       | `payments.allocation.created`, `finance.invoice.status_changed` to `PARTIAL`                                                     | Covered                                                       |
| Refunds and reversals                                                                  | `payments.refund_request.*`, `payments.refund.*`, `payments.transaction.status_changed` to `REVERSED`                            | Covered                                                       |
| Cash, M-Pesa, card transactions                                                        | `payments.cash_movement.*`, `payments.transaction.*` (method is in the record, not the event)                                    | Covered                                                       |
| Rider settlements                                                                      | `delivery.custody_obligation.*`, `delivery.custody_movement.*`                                                                   | Covered                                                       |
| Payment reconciliation                                                                 | `payments.reconciliation_session.*`, `payments.match.*`, `payments.exception.*`                                                  | Covered                                                       |
| Stock receipts, deductions, adjustments, transfers                                     | `inventory.stock_movement.created` (movement type is in the record)                                                              | Covered for movements committed through the transaction state |
| Stock wastage / breakage                                                               | `inventory.wastage.*`, `inventory.breakage.*`                                                                                    | Covered                                                       |
| Purchase orders, supplier deliveries                                                   | `procurement.purchase_order.*` (`RECEIVED`, `PARTIAL`)                                                                           | Covered                                                       |
| Requisitions, supplier invoices and returns                                            | Procurement module tables (`migrations/0007`)                                                                                    | Not covered                                                   |
| Kitchen and bar order (ticket) creation                                                | `kitchen.ticket.created`                                                                                                         | Covered                                                       |
| Kitchen and bar status changes                                                         | `pos.order.updated` / `status_changed` (line production status is in the order)                                                  | Covered                                                       |
| Preparation records, production batches, yield, portion availability                   | Prep and cookbook module tables                                                                                                  | Not covered                                                   |
| Recipe changes                                                                         | `kitchen.recipe.*`                                                                                                               | Covered                                                       |
| Invoice and receipt issuance                                                           | `finance.invoice.created`, `finance.receipt.created`                                                                             | Covered                                                       |
| Credit notes                                                                           | No credit-note record exists in the transaction state                                                                            | Not present                                                   |
| Journal entries                                                                        | `finance.journal_entry.*`, `finance.payment_journal.*`                                                                           | Covered                                                       |
| Supplier settlements                                                                   | Procurement payables tables                                                                                                      | Not covered                                                   |
| Customer credit allocation                                                             | `finance.customer_account_entry.*`                                                                                               | Covered                                                       |
| Daily closing                                                                          | `finance.day_close.*`, `payments.drawer_session.*`, `payments.cash_drawer.*`                                                     | Covered                                                       |
| Financial period closing and reopening                                                 | `period_closes` table (`migrations/0043`)                                                                                        | Not covered                                                   |
| Marketplace order ingestion / cancellation                                             | `pos.order.created` / `status_changed`, `marketplace.receivable.*`                                                               | Covered                                                       |
| External order acknowledgement                                                         | Integration outbox tables                                                                                                        | Not covered                                                   |
| Marketplace product availability                                                       | Availability and configuration tables                                                                                            | Not covered                                                   |
| Product, menu, price, modifier, tax, branch, permission, printer and business settings | Configuration tables; signalled by the existing tenant configuration revision returned by `GET status` (`configurationRevision`) | Signalled, not evented                                        |

Configuration changes are written by many module APIs outside one transaction boundary and
are already tracked by `configuration_revisions` (one revision per restaurant, bumped after
each change). Duplicating them as events would need every configuration writer changed and
would still not be atomic with the existing post-commit revision bump. Phase 2 therefore
exposes the configuration revision to installations; Phase 3 configuration projections reload
when it moves.
