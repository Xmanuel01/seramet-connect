# Data ownership matrix

Generated from `src/hybrid/data-ownership.ts` (the code is the source of truth; the test
"data ownership matrix" in `src/hybrid/phase-4-contracts.test.ts` checks that every named table
exists and that money is never decided by last write wins). Classes: CLOUD_AUTHORITATIVE,
LOCAL_AUTHORITATIVE, SHARED_EXPLICIT_OWNER, APPEND_ONLY, DERIVED, LOCAL_ONLY, CLOUD_ONLY.

"Fingerprinted" means the cloud compares a SHA-256 of the record's business fields (money,
quantities, statuses, ids, business date) after replay with what the till committed, and holds
the command if they differ.

| Data                                                 | Class                 | Writer                                                                                   | Direction      | Conflict strategy            | Offline    | Fingerprinted |
| ---------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------- | -------------- | ---------------------------- | ---------- | ------------- |
| **orders** (POS and order management)                | SHARED_EXPLICIT_OWNER | Creator: the till holding authority (local orders) or the cloud (marketplace, guest)     | OWNER_TO_OTHER | SINGLE_OWNER_STATE_MACHINE   | READ_WRITE | yes           |
| **payments** (Payments)                              | APPEND_ONLY           | The till holding authority (cash, verified references) or the cloud (provider callbacks) | OWNER_TO_OTHER | IMMUTABLE_COMPENSATE         | READ_WRITE | yes           |
| **invoices** (Finance and accounting)                | SHARED_EXPLICIT_OWNER | Creator of the order the bill is for                                                     | OWNER_TO_OTHER | SINGLE_OWNER_STATE_MACHINE   | READ_WRITE | yes           |
| **receipts** (Finance and accounting)                | APPEND_ONLY           | Whoever settles the invoice                                                              | OWNER_TO_OTHER | IMMUTABLE_COMPENSATE         | READ_WRITE | yes           |
| **refunds** (Payments)                               | SHARED_EXPLICIT_OWNER | Creator of the refund request; approval by permitted staff                               | OWNER_TO_OTHER | SINGLE_OWNER_STATE_MACHINE   | READ_WRITE | yes           |
| **inventory-movements** (Inventory and procurement)  | APPEND_ONLY           | The branch writer that consumed, wasted or received the stock                            | BOTH_APPEND    | MOVEMENT_LEDGER              | READ_WRITE | yes           |
| **inventory-balances** (Inventory and procurement)   | DERIVED               | Recomputed from movements by the shared rules on each side                               | OWNER_TO_OTHER | MOVEMENT_LEDGER              | READ_WRITE | no            |
| **recipes** (Kitchen and bar)                        | CLOUD_AUTHORITATIVE   | Cloud (menu and stock managers)                                                          | CLOUD_TO_LOCAL | CLOUD_VERSION_WINS           | READ_ONLY  | no            |
| **production-records** (Kitchen and bar)             | APPEND_ONLY           | Owner of the order                                                                       | OWNER_TO_OTHER | IMMUTABLE_COMPENSATE         | READ_WRITE | no            |
| **kitchen-bar-tickets** (Kitchen and bar)            | SHARED_EXPLICIT_OWNER | Owner of the order; the printer service settles the obligation                           | OWNER_TO_OTHER | SINGLE_OWNER_STATE_MACHINE   | READ_WRITE | no            |
| **delivery-assignments** (Delivery and marketplace)  | SHARED_EXPLICIT_OWNER | Owner of the order (rider assignment and collection)                                     | OWNER_TO_OTHER | SINGLE_OWNER_STATE_MACHINE   | READ_WRITE | yes           |
| **rider-settlements** (Delivery and marketplace)     | APPEND_ONLY           | The till that collects from the rider; settlement batches in the cloud                   | OWNER_TO_OTHER | IMMUTABLE_COMPENSATE         | READ_WRITE | yes           |
| **financial-journals** (Finance and accounting)      | APPEND_ONLY           | Posted by the shared rules from the source document, on the side that owns it            | OWNER_TO_OTHER | IMMUTABLE_COMPENSATE         | READ_WRITE | yes           |
| **cash-movements** (Payments)                        | SHARED_EXPLICIT_OWNER | The device whose drawer it is                                                            | OWNER_TO_OTHER | SINGLE_OWNER_STATE_MACHINE   | READ_WRITE | yes           |
| **daily-closing** (Finance and accounting)           | CLOUD_AUTHORITATIVE   | Cloud only: final closing needs every branch transaction synchronised                    | CLOUD_TO_LOCAL | CLOUD_VERSION_WINS           | READ_ONLY  | no            |
| **financial-periods** (Finance and accounting)       | CLOUD_ONLY            | Cloud finance                                                                            | NONE           | NONE                         | NONE       | no            |
| **payment-reconciliation** (Payments)                | CLOUD_AUTHORITATIVE   | Cloud payment providers and reconciliation workflow                                      | CLOUD_TO_LOCAL | CLOUD_VERSION_WINS           | READ_ONLY  | no            |
| **marketplace-orders** (Delivery and marketplace)    | CLOUD_AUTHORITATIVE   | Cloud integration runtime (provider webhooks); orders reach the till as events           | CLOUD_TO_LOCAL | CLOUD_VERSION_WINS           | READ_ONLY  | no            |
| **stored-value-and-credit** (Finance and accounting) | CLOUD_AUTHORITATIVE   | Cloud (balances span branches)                                                           | CLOUD_TO_LOCAL | CLOUD_VERSION_WINS           | READ_ONLY  | no            |
| **procurement** (Inventory and procurement)          | CLOUD_AUTHORITATIVE   | Cloud                                                                                    | CLOUD_TO_LOCAL | CLOUD_VERSION_WINS           | READ_ONLY  | no            |
| **workforce** (Workforce)                            | CLOUD_AUTHORITATIVE   | Cloud                                                                                    | CLOUD_TO_LOCAL | CLOUD_VERSION_WINS           | READ_ONLY  | no            |
| **products-and-menu** (Menu)                         | CLOUD_AUTHORITATIVE   | Cloud menu managers                                                                      | CLOUD_TO_LOCAL | CLOUD_VERSION_WINS           | READ_ONLY  | no            |
| **portions-and-goods-counts** (Inventory)            | CLOUD_ONLY            | Kitchen and stock staff; sales take from it when the cloud records them                  | NONE           | NONE                         | NONE       | no            |
| **pricing-taxes-discounts** (Finance and accounting) | CLOUD_AUTHORITATIVE   | Cloud finance                                                                            | CLOUD_TO_LOCAL | CLOUD_VERSION_WINS           | READ_ONLY  | no            |
| **staff-permissions** (Security)                     | CLOUD_AUTHORITATIVE   | Cloud administrators                                                                     | CLOUD_TO_LOCAL | CLOUD_PERMISSION_WITH_EXPIRY | READ_ONLY  | no            |
| **branch-settings** (Setup)                          | CLOUD_AUTHORITATIVE   | Cloud administrators                                                                     | CLOUD_TO_LOCAL | CLOUD_VERSION_WINS           | READ_ONLY  | no            |
| **printer-configurations** (Printing)                | SHARED_EXPLICIT_OWNER | Cloud configures printers; the till owns its print jobs                                  | CLOUD_TO_LOCAL | VERSIONED_LAST_WRITER        | READ_ONLY  | no            |
| **audit-records** (Security)                         | APPEND_ONLY           | Each side writes its own; the cloud keeps the commit audit of replayed commands          | BOTH_APPEND    | IMMUTABLE_COMPENSATE         | READ_WRITE | no            |
| **sync-infrastructure** (Hybrid synchronisation)     | LOCAL_ONLY            | Each side's synchronisation engine for its own bookkeeping                               | NONE           | NONE                         | READ_WRITE | no            |

## Per entity detail

### orders

- **Storage:** `state:orders`
- **Readers:** Branch staff; remote managers (cloud copy)
- **Versioning:** Record version + aggregate version per event; status transitions validated
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** Cancel or void with reason; never removed
- **Security:** Tenant and branch of the enrollment; device credential, never staff session

### payments

- **Storage:** `state:payments`, `payments:transactions`, `payments:allocations`
- **Readers:** Branch cashier and managers
- **Versioning:** Created once per command key; corrections are reversals
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** No hard delete; voids, reversals and compensating records
- **Security:** Tenant and branch of the enrollment; device credential, never staff session; no card or wallet credentials stored

### invoices

- **Storage:** `state:bills`
- **Readers:** Branch staff; remote managers
- **Versioning:** Record version; amounts fingerprinted on replay
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** Void with corrected invoice (replacesBillId)
- **Security:** Tenant and branch of the enrollment; device credential, never staff session

### receipts

- **Storage:** `state:receipts`
- **Readers:** Branch staff; customers on request
- **Versioning:** Created once; reprints recorded separately
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** No hard delete; voids, reversals and compensating records
- **Security:** Tenant and branch of the enrollment; device credential, never staff session

### refunds

- **Storage:** `state:refunds`, `payments:refunds`
- **Readers:** Branch managers
- **Versioning:** Status machine REQUESTED > APPROVED/REJECTED > PAID
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** No hard delete; voids, reversals and compensating records
- **Security:** Tenant and branch of the enrollment; device credential, never staff session; sensitive: online confirmation of the approver within 12 h

### inventory-movements

- **Storage:** `state:stockMovements`, `state:wastageRecords`, `state:breakageRecords`
- **Readers:** Branch and stock managers
- **Versioning:** One movement per order and item (PR 372); never edited
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** Reversing movement
- **Security:** Tenant and branch of the enrollment; device credential, never staff session

### inventory-balances

- **Storage:** `state:inventory`
- **Readers:** Branch and stock managers
- **Versioning:** Version-forward copy; balance never uploaded as an authority
- **Retention:** Current balance only
- **Deletion:** Deactivate item
- **Security:** Tenant and branch of the enrollment; device credential, never staff session

### recipes

- **Storage:** `state:recipes`
- **Readers:** Tills of the restaurant
- **Versioning:** Record version; consumption uses the recipe in force at the sale
- **Retention:** Current and superseded versions in the audit trail
- **Deletion:** Deactivate
- **Security:** Tenant scoped

### production-records

- **Storage:** `state:productionAmendments`, `state:costControlSnapshots`
- **Readers:** Kitchen leads and managers
- **Versioning:** Created once per command key
- **Retention:** Operational: one year
- **Deletion:** No hard delete; voids, reversals and compensating records
- **Security:** Tenant and branch of the enrollment; device credential, never staff session

### kitchen-bar-tickets

- **Storage:** `state:kitchenPrintObligations`
- **Readers:** Kitchen and bar stations
- **Versioning:** Claim/settle states; reprints are new obligations
- **Retention:** Operational: 90 days
- **Deletion:** Settled or cancelled
- **Security:** Tenant and branch of the enrollment; device credential, never staff session

### delivery-assignments

- **Storage:** `payments:custodyObligations`, `payments:custodyMovements`
- **Readers:** Dispatch and cashiers
- **Versioning:** Custody movements append-only; obligation status machine
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** No hard delete; voids, reversals and compensating records
- **Security:** Tenant and branch of the enrollment; device credential, never staff session

### rider-settlements

- **Storage:** `payments:collections`, `payments:settlementBatches`, `payments:settlementLines`
- **Readers:** Cashiers and finance
- **Versioning:** Created once per command key
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** No hard delete; voids, reversals and compensating records
- **Security:** Tenant and branch of the enrollment; device credential, never staff session

### financial-journals

- **Storage:** `state:journalEntries`, `payments:journals`
- **Readers:** Finance
- **Versioning:** Posted once; reversals are new entries
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** No hard delete; voids, reversals and compensating records
- **Security:** Tenant scoped; branch on each line

### cash-movements

- **Storage:** `state:cashDrawers`, `payments:drawerSessions`, `payments:cashMovements`
- **Readers:** Cashier, supervisor, finance
- **Versioning:** Drawer session state machine; movements append-only
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** No hard delete; voids, reversals and compensating records
- **Security:** Tenant and branch of the enrollment; device credential, never staff session; sensitive movements need online confirmation within 12 h

### daily-closing

- **Storage:** `payments:dayCloses`, `payments:closingPolicies`
- **Readers:** Managers and finance
- **Versioning:** Close/reopen state machine with permissions
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** Authorised reopening only
- **Security:** Close and reopen permissions

### financial-periods

- **Storage:** `financial_periods`, `period_closes`, `fiscal_calendars`, `day_closes`
- **Readers:** Finance
- **Versioning:** Period lock state; replay into a locked period is refused and reviewed
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** Never
- **Security:** Finance permissions

### payment-reconciliation

- **Storage:** `state:paymentIntents`, `state:externalTransactions`, `state:reconciliationMatches`, `payments:accounts`, `payments:intents`, `payments:bankTransactions`, `payments:reconciliationSessions`, `payments:reconciliationRules`, `payments:matches`, `payments:exceptions`, `payments:disputes`, `payments:fraudFlags`
- **Readers:** Finance; the till sees verification results
- **Versioning:** Provider event idempotency; record version
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** No hard delete; voids, reversals and compensating records
- **Security:** No instrument data on the till

### marketplace-orders

- **Storage:** `state:marketplaceReceivables`, `state:marketplaceCharges`
- **Readers:** Branch kitchen and dispatch
- **Versioning:** External order identity mapping; webhook idempotency
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** Provider cancellation
- **Security:** Provider credentials stay in the cloud

### stored-value-and-credit

- **Storage:** `payments:storedValueAccounts`, `payments:customerAccounts`, `payments:customerAccountEntries`
- **Readers:** Cashiers
- **Versioning:** Entries append-only
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** No hard delete; voids, reversals and compensating records
- **Security:** Not spendable offline (no cross-branch balance guarantee)

### procurement

- **Storage:** `state:purchaseOrders`
- **Readers:** Stock managers
- **Versioning:** Record version
- **Retention:** Kept for the statutory accounting period; never pruned by sync
- **Deletion:** Cancel
- **Security:** Tenant scoped

### workforce

- **Storage:** `state:employees`, `state:attendanceRecords`
- **Readers:** Managers
- **Versioning:** Record version
- **Retention:** Employment records policy
- **Deletion:** Deactivate
- **Security:** Personal data minimised on the till

### products-and-menu

- **Storage:** `menu_catalog_items`, `menu_item_branch_settings`, `order_modifiers`
- **Readers:** Tills
- **Versioning:** Configuration revision; orders keep the price they were taken at
- **Retention:** Current; history in audit
- **Deletion:** Deactivate (tombstone by active=0)
- **Security:** Tenant scoped

### portions-and-goods-counts

- **Storage:** `item_counts`, `item_count_items`, `item_count_movements`, `item_count_settings`
- **Readers:** Branch staff
- **Versioning:** Record version; movements are append-only
- **Retention:** Operational stock records
- **Deletion:** Deactivate
- **Security:** Tenant and branch scoped

### pricing-taxes-discounts

- **Storage:** `tax_service_rules`
- **Readers:** Tills
- **Versioning:** Configuration revision; effective dates honoured by the shared rules
- **Retention:** History kept
- **Deletion:** Deactivate
- **Security:** Tenant scoped

### staff-permissions

- **Storage:** `users`, `roles`, `role_permissions`, `user_roles`, `user_branches`, `employee_pin_credentials`
- **Readers:** Tills (cached for PIN sign-in)
- **Versioning:** Configuration revision; offline use expires after the offline authorisation period
- **Retention:** Current
- **Deletion:** Deactivate; local sessions revoked on refresh
- **Security:** PIN hashes only; cloud re-authorises every replayed command

### branch-settings

- **Storage:** `tenants`, `branches`, `order_channels`, `payment_methods`, `stations`, `pos_security_policies`
- **Readers:** Tills
- **Versioning:** Configuration revision
- **Retention:** Current
- **Deletion:** Deactivate
- **Security:** Tenant scoped

### printer-configurations

- **Storage:** `hardware_devices`, `print_routes`, `document_templates`, `local_print_jobs`
- **Readers:** Tills
- **Versioning:** Configuration revision (non-financial metadata)
- **Retention:** Print jobs: 30 days on the till
- **Deletion:** Deactivate printer; jobs pruned
- **Security:** Loopback-only print bridge

### audit-records

- **Storage:** `state:auditEvents`, `payments:auditEvents`, `audit_events`, `local_audit_log`
- **Readers:** Administrators
- **Versioning:** Append-only
- **Retention:** Seven years (financial audit)
- **Deletion:** Never
- **Security:** No credentials or payment instrument data

### sync-infrastructure

- **Storage:** `domain_events`, `sync_devices`, `hybrid_ingested_commands`, `hybrid_branch_authority`, `local_outbound_commands`, `local_inbound_events`, `local_sessions`, `local_backups`
- **Readers:** Diagnostics and support
- **Versioning:** Sequences and checkpoints
- **Retention:** Events: until every active installation acknowledged and the minimum age passed
- **Deletion:** Pruned by retention; never while needed by an active device
- **Security:** Credentials hashed; tokens never logged
