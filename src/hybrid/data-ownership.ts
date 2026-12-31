import { domainEventCatalogue } from "@/hybrid/domain-events";

/**
 * Data ownership matrix (docs/hybrid/phase-4/DATA_OWNERSHIP_MATRIX.md).
 *
 * Every kind of data in Seramet has exactly one entry: who may write it, who may read it, which
 * way it is synchronised, and how a conflict on it is resolved. The ingestion endpoint, the
 * inbound applier and the conflict policy read this table, so a change of policy is a change
 * here, reviewed and tested, not a change scattered through code. Each transaction-state record
 * type (the Phase 2 event catalogue) must appear here; the test fails otherwise.
 *
 * Nothing here is restaurant business policy: it is the platform's data contract.
 */
export const ownershipClasses = [
  /** Only the cloud writes it; installations hold a read-only, versioned copy. */
  "CLOUD_AUTHORITATIVE",
  /** Written by the installation holding the branch's authority; the cloud replays it. */
  "LOCAL_AUTHORITATIVE",
  /** Either side may create it; each record has one owner (its creator) and only it changes it. */
  "SHARED_EXPLICIT_OWNER",
  /** Never changed after it is written; corrections are new compensating records. */
  "APPEND_ONLY",
  /** Recomputed from other data; never synchronised as an authority. */
  "DERIVED",
  /** Exists only on the installation (sessions, print jobs, backups). */
  "LOCAL_ONLY",
  /** Exists only in the cloud (provider credentials, other branches, platform administration). */
  "CLOUD_ONLY",
] as const;
export type OwnershipClass = (typeof ownershipClasses)[number];

export const conflictStrategies = [
  /** Cloud version wins; the installation applies newer versions only (version-forward). */
  "CLOUD_VERSION_WINS",
  /** One owner per record; state transitions validated by the shared rules on replay. */
  "SINGLE_OWNER_STATE_MACHINE",
  /** Immutable, idempotent by command key; differences are corrected by compensating records. */
  "IMMUTABLE_COMPENSATE",
  /** Movements are synchronised, never balances; balances are recomputed from movements. */
  "MOVEMENT_LEDGER",
  /** Cloud permission changes apply; offline use bounded by the offline authorisation expiry. */
  "CLOUD_PERMISSION_WITH_EXPIRY",
  /** Version-checked last writer wins: allowed only for non-financial metadata. */
  "VERSIONED_LAST_WRITER",
  /** Recomputed on each side; a difference is a reconciliation finding, not a conflict. */
  "RECOMPUTE",
  /** Not synchronised. */
  "NONE",
] as const;
export type ConflictStrategy = (typeof conflictStrategies)[number];

export type SyncDirection =
  "LOCAL_TO_CLOUD" | "CLOUD_TO_LOCAL" | "OWNER_TO_OTHER" | "BOTH_APPEND" | "NONE";

export type OwnershipEntry = {
  /** Stable identifier of the data kind. */
  id: string;
  module: string;
  /** Authoritative-store entity types (state:..., payments:...) or relational tables. */
  storage: readonly string[];
  ownership: OwnershipClass;
  writer: string;
  readers: string;
  direction: SyncDirection;
  conflict: ConflictStrategy;
  versioning: string;
  retention: string;
  deletion: string;
  offline: "READ_WRITE" | "READ_ONLY" | "NONE";
  security: string;
  /**
   * Financial or stock significance: the cloud compares the business fingerprint of the
   * replayed record with the one the till committed, and refuses silently differing money.
   */
  fingerprinted: boolean;
};

const FINANCIAL_RETENTION = "Kept for the statutory accounting period; never pruned by sync";
const NO_HARD_DELETE = "No hard delete; voids, reversals and compensating records";
const LOCAL_BRANCH = "Tenant and branch of the enrollment; device credential, never staff session";

export const dataOwnershipMatrix: readonly OwnershipEntry[] = [
  {
    id: "orders",
    module: "POS and order management",
    storage: ["state:orders"],
    ownership: "SHARED_EXPLICIT_OWNER",
    writer: "Creator: the till holding authority (local orders) or the cloud (marketplace, guest)",
    readers: "Branch staff; remote managers (cloud copy)",
    direction: "OWNER_TO_OTHER",
    conflict: "SINGLE_OWNER_STATE_MACHINE",
    versioning: "Record version + aggregate version per event; status transitions validated",
    retention: FINANCIAL_RETENTION,
    deletion: "Cancel or void with reason; never removed",
    offline: "READ_WRITE",
    security: LOCAL_BRANCH,
    fingerprinted: true,
  },
  {
    id: "payments",
    module: "Payments",
    storage: ["state:payments", "payments:transactions", "payments:allocations"],
    ownership: "APPEND_ONLY",
    writer:
      "The till holding authority (cash, verified references) or the cloud (provider callbacks)",
    readers: "Branch cashier and managers",
    direction: "OWNER_TO_OTHER",
    conflict: "IMMUTABLE_COMPENSATE",
    versioning: "Created once per command key; corrections are reversals",
    retention: FINANCIAL_RETENTION,
    deletion: NO_HARD_DELETE,
    offline: "READ_WRITE",
    security: `${LOCAL_BRANCH}; no card or wallet credentials stored`,
    fingerprinted: true,
  },
  {
    id: "invoices",
    module: "Finance and accounting",
    storage: ["state:bills"],
    ownership: "SHARED_EXPLICIT_OWNER",
    writer: "Creator of the order the bill is for",
    readers: "Branch staff; remote managers",
    direction: "OWNER_TO_OTHER",
    conflict: "SINGLE_OWNER_STATE_MACHINE",
    versioning: "Record version; amounts fingerprinted on replay",
    retention: FINANCIAL_RETENTION,
    deletion: "Void with corrected invoice (replacesBillId)",
    offline: "READ_WRITE",
    security: LOCAL_BRANCH,
    fingerprinted: true,
  },
  {
    id: "receipts",
    module: "Finance and accounting",
    storage: ["state:receipts"],
    ownership: "APPEND_ONLY",
    writer: "Whoever settles the invoice",
    readers: "Branch staff; customers on request",
    direction: "OWNER_TO_OTHER",
    conflict: "IMMUTABLE_COMPENSATE",
    versioning: "Created once; reprints recorded separately",
    retention: FINANCIAL_RETENTION,
    deletion: NO_HARD_DELETE,
    offline: "READ_WRITE",
    security: LOCAL_BRANCH,
    fingerprinted: true,
  },
  {
    id: "refunds",
    module: "Payments",
    storage: ["state:refunds", "payments:refunds"],
    ownership: "SHARED_EXPLICIT_OWNER",
    writer: "Creator of the refund request; approval by permitted staff",
    readers: "Branch managers",
    direction: "OWNER_TO_OTHER",
    conflict: "SINGLE_OWNER_STATE_MACHINE",
    versioning: "Status machine REQUESTED > APPROVED/REJECTED > PAID",
    retention: FINANCIAL_RETENTION,
    deletion: NO_HARD_DELETE,
    offline: "READ_WRITE",
    security: `${LOCAL_BRANCH}; sensitive: online confirmation of the approver within 12 h`,
    fingerprinted: true,
  },
  {
    id: "inventory-movements",
    module: "Inventory and procurement",
    storage: ["state:stockMovements", "state:wastageRecords", "state:breakageRecords"],
    ownership: "APPEND_ONLY",
    writer: "The branch writer that consumed, wasted or received the stock",
    readers: "Branch and stock managers",
    direction: "BOTH_APPEND",
    conflict: "MOVEMENT_LEDGER",
    versioning: "One movement per order and item (PR 372); never edited",
    retention: FINANCIAL_RETENTION,
    deletion: "Reversing movement",
    offline: "READ_WRITE",
    security: LOCAL_BRANCH,
    fingerprinted: true,
  },
  {
    id: "inventory-balances",
    module: "Inventory and procurement",
    storage: ["state:inventory"],
    ownership: "DERIVED",
    writer: "Recomputed from movements by the shared rules on each side",
    readers: "Branch and stock managers",
    direction: "OWNER_TO_OTHER",
    conflict: "MOVEMENT_LEDGER",
    versioning: "Version-forward copy; balance never uploaded as an authority",
    retention: "Current balance only",
    deletion: "Deactivate item",
    offline: "READ_WRITE",
    security: LOCAL_BRANCH,
    // A balance legitimately differs while the cloud received stock the till has not seen yet;
    // the movements are compared instead, and reconciliation reports the balance difference.
    fingerprinted: false,
  },
  {
    id: "recipes",
    module: "Kitchen and bar",
    storage: ["state:recipes"],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud (menu and stock managers)",
    readers: "Tills of the restaurant",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_VERSION_WINS",
    versioning: "Record version; consumption uses the recipe in force at the sale",
    retention: "Current and superseded versions in the audit trail",
    deletion: "Deactivate",
    offline: "READ_ONLY",
    security: "Tenant scoped",
    fingerprinted: false,
  },
  {
    id: "production-records",
    module: "Kitchen and bar",
    storage: ["state:productionAmendments", "state:costControlSnapshots"],
    ownership: "APPEND_ONLY",
    writer: "Owner of the order",
    readers: "Kitchen leads and managers",
    direction: "OWNER_TO_OTHER",
    conflict: "IMMUTABLE_COMPENSATE",
    versioning: "Created once per command key",
    retention: "Operational: one year",
    deletion: NO_HARD_DELETE,
    offline: "READ_WRITE",
    security: LOCAL_BRANCH,
    fingerprinted: false,
  },
  {
    id: "kitchen-bar-tickets",
    module: "Kitchen and bar",
    storage: ["state:kitchenPrintObligations"],
    ownership: "SHARED_EXPLICIT_OWNER",
    writer: "Owner of the order; the printer service settles the obligation",
    readers: "Kitchen and bar stations",
    direction: "OWNER_TO_OTHER",
    conflict: "SINGLE_OWNER_STATE_MACHINE",
    versioning: "Claim/settle states; reprints are new obligations",
    retention: "Operational: 90 days",
    deletion: "Settled or cancelled",
    offline: "READ_WRITE",
    security: LOCAL_BRANCH,
    fingerprinted: false,
  },
  {
    id: "delivery-assignments",
    module: "Delivery and marketplace",
    storage: ["payments:custodyObligations", "payments:custodyMovements"],
    ownership: "SHARED_EXPLICIT_OWNER",
    writer: "Owner of the order (rider assignment and collection)",
    readers: "Dispatch and cashiers",
    direction: "OWNER_TO_OTHER",
    conflict: "SINGLE_OWNER_STATE_MACHINE",
    versioning: "Custody movements append-only; obligation status machine",
    retention: FINANCIAL_RETENTION,
    deletion: NO_HARD_DELETE,
    offline: "READ_WRITE",
    security: LOCAL_BRANCH,
    fingerprinted: true,
  },
  {
    id: "rider-settlements",
    module: "Delivery and marketplace",
    storage: ["payments:collections", "payments:settlementBatches", "payments:settlementLines"],
    ownership: "APPEND_ONLY",
    writer: "The till that collects from the rider; settlement batches in the cloud",
    readers: "Cashiers and finance",
    direction: "OWNER_TO_OTHER",
    conflict: "IMMUTABLE_COMPENSATE",
    versioning: "Created once per command key",
    retention: FINANCIAL_RETENTION,
    deletion: NO_HARD_DELETE,
    offline: "READ_WRITE",
    security: LOCAL_BRANCH,
    fingerprinted: true,
  },
  {
    id: "financial-journals",
    module: "Finance and accounting",
    storage: ["state:journalEntries", "payments:journals"],
    ownership: "APPEND_ONLY",
    writer: "Posted by the shared rules from the source document, on the side that owns it",
    readers: "Finance",
    direction: "OWNER_TO_OTHER",
    conflict: "IMMUTABLE_COMPENSATE",
    versioning: "Posted once; reversals are new entries",
    retention: FINANCIAL_RETENTION,
    deletion: NO_HARD_DELETE,
    offline: "READ_WRITE",
    security: "Tenant scoped; branch on each line",
    fingerprinted: true,
  },
  {
    id: "cash-movements",
    module: "Payments",
    storage: [
      "state:cashDrawers",
      "payments:drawerSessions",
      "payments:cashMovements",
      "payments:cashRequests",
      "payments:overpayments",
      "payments:tipPayouts",
    ],
    ownership: "SHARED_EXPLICIT_OWNER",
    writer: "The device whose drawer it is",
    readers: "Cashier, supervisor, finance",
    direction: "OWNER_TO_OTHER",
    conflict: "SINGLE_OWNER_STATE_MACHINE",
    versioning: "Drawer session state machine; movements append-only",
    retention: FINANCIAL_RETENTION,
    deletion: NO_HARD_DELETE,
    offline: "READ_WRITE",
    security: `${LOCAL_BRANCH}; sensitive movements need online confirmation within 12 h`,
    fingerprinted: true,
  },
  {
    id: "daily-closing",
    module: "Finance and accounting",
    storage: ["payments:dayCloses", "payments:closingPolicies"],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud only: final closing needs every branch transaction synchronised",
    readers: "Managers and finance",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_VERSION_WINS",
    versioning: "Close/reopen state machine with permissions",
    retention: FINANCIAL_RETENTION,
    deletion: "Authorised reopening only",
    offline: "READ_ONLY",
    security: "Close and reopen permissions",
    fingerprinted: false,
  },
  {
    id: "financial-periods",
    module: "Finance and accounting",
    storage: ["financial_periods", "period_closes", "fiscal_calendars", "day_closes"],
    ownership: "CLOUD_ONLY",
    writer: "Cloud finance",
    readers: "Finance",
    direction: "NONE",
    conflict: "NONE",
    versioning: "Period lock state; replay into a locked period is refused and reviewed",
    retention: FINANCIAL_RETENTION,
    deletion: "Never",
    offline: "NONE",
    security: "Finance permissions",
    fingerprinted: false,
  },
  {
    id: "payment-reconciliation",
    module: "Payments",
    storage: [
      "state:paymentIntents",
      "state:externalTransactions",
      "state:reconciliationMatches",
      "payments:accounts",
      "payments:intents",
      "payments:bankTransactions",
      "payments:reconciliationSessions",
      "payments:reconciliationRules",
      "payments:matches",
      "payments:exceptions",
      "payments:disputes",
      "payments:fraudFlags",
    ],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud payment providers and reconciliation workflow",
    readers: "Finance; the till sees verification results",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_VERSION_WINS",
    versioning: "Provider event idempotency; record version",
    retention: FINANCIAL_RETENTION,
    deletion: NO_HARD_DELETE,
    offline: "READ_ONLY",
    security: "No instrument data on the till",
    fingerprinted: false,
  },
  {
    id: "marketplace-orders",
    module: "Delivery and marketplace",
    storage: ["state:marketplaceReceivables", "state:marketplaceCharges"],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud integration runtime (provider webhooks); orders reach the till as events",
    readers: "Branch kitchen and dispatch",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_VERSION_WINS",
    versioning: "External order identity mapping; webhook idempotency",
    retention: FINANCIAL_RETENTION,
    deletion: "Provider cancellation",
    offline: "READ_ONLY",
    security: "Provider credentials stay in the cloud",
    fingerprinted: false,
  },
  {
    id: "stored-value-and-credit",
    module: "Finance and accounting",
    storage: [
      "payments:storedValueAccounts",
      "payments:customerAccounts",
      "payments:customerAccountEntries",
    ],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud (balances span branches)",
    readers: "Cashiers",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_VERSION_WINS",
    versioning: "Entries append-only",
    retention: FINANCIAL_RETENTION,
    deletion: NO_HARD_DELETE,
    offline: "READ_ONLY",
    security: "Not spendable offline (no cross-branch balance guarantee)",
    fingerprinted: false,
  },
  {
    id: "procurement",
    module: "Inventory and procurement",
    storage: ["state:purchaseOrders"],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud",
    readers: "Stock managers",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_VERSION_WINS",
    versioning: "Record version",
    retention: FINANCIAL_RETENTION,
    deletion: "Cancel",
    offline: "READ_ONLY",
    security: "Tenant scoped",
    fingerprinted: false,
  },
  {
    id: "workforce",
    module: "Workforce",
    storage: ["state:employees", "state:attendanceRecords"],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud",
    readers: "Managers",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_VERSION_WINS",
    versioning: "Record version",
    retention: "Employment records policy",
    deletion: "Deactivate",
    offline: "READ_ONLY",
    security: "Personal data minimised on the till",
    fingerprinted: false,
  },
  {
    id: "products-and-menu",
    module: "Menu",
    storage: ["menu_catalog_items", "menu_item_branch_settings", "order_modifiers"],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud menu managers",
    readers: "Tills",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_VERSION_WINS",
    versioning: "Configuration revision; orders keep the price they were taken at",
    retention: "Current; history in audit",
    deletion: "Deactivate (tombstone by active=0)",
    offline: "READ_ONLY",
    security: "Tenant scoped",
    fingerprinted: false,
  },
  {
    id: "portions-and-goods-counts",
    module: "Inventory",
    storage: ["item_counts", "item_count_items", "item_count_movements", "item_count_settings"],
    ownership: "CLOUD_ONLY",
    writer: "Kitchen and stock staff; sales take from it when the cloud records them",
    readers: "Branch staff",
    direction: "NONE",
    conflict: "NONE",
    versioning: "Record version; movements are append-only",
    retention: "Operational stock records",
    deletion: "Deactivate",
    offline: "NONE",
    security: "Tenant and branch scoped",
    fingerprinted: false,
  },
  {
    id: "pricing-taxes-discounts",
    module: "Finance and accounting",
    storage: ["tax_service_rules"],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud finance",
    readers: "Tills",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_VERSION_WINS",
    versioning: "Configuration revision; effective dates honoured by the shared rules",
    retention: "History kept",
    deletion: "Deactivate",
    offline: "READ_ONLY",
    security: "Tenant scoped",
    fingerprinted: false,
  },
  {
    id: "staff-permissions",
    module: "Security",
    storage: [
      "users",
      "roles",
      "role_permissions",
      "user_roles",
      "user_branches",
      "employee_pin_credentials",
    ],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud administrators",
    readers: "Tills (cached for PIN sign-in)",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_PERMISSION_WITH_EXPIRY",
    versioning:
      "Configuration revision; offline use expires after the offline authorisation period",
    retention: "Current",
    deletion: "Deactivate; local sessions revoked on refresh",
    offline: "READ_ONLY",
    security: "PIN hashes only; cloud re-authorises every replayed command",
    fingerprinted: false,
  },
  {
    id: "branch-settings",
    module: "Setup",
    storage: [
      "tenants",
      "branches",
      "order_channels",
      "payment_methods",
      "stations",
      "pos_security_policies",
    ],
    ownership: "CLOUD_AUTHORITATIVE",
    writer: "Cloud administrators",
    readers: "Tills",
    direction: "CLOUD_TO_LOCAL",
    conflict: "CLOUD_VERSION_WINS",
    versioning: "Configuration revision",
    retention: "Current",
    deletion: "Deactivate",
    offline: "READ_ONLY",
    security: "Tenant scoped",
    fingerprinted: false,
  },
  {
    id: "printer-configurations",
    module: "Printing",
    storage: ["hardware_devices", "print_routes", "document_templates", "local_print_jobs"],
    ownership: "SHARED_EXPLICIT_OWNER",
    writer: "Cloud configures printers; the till owns its print jobs",
    readers: "Tills",
    direction: "CLOUD_TO_LOCAL",
    conflict: "VERSIONED_LAST_WRITER",
    versioning: "Configuration revision (non-financial metadata)",
    retention: "Print jobs: 30 days on the till",
    deletion: "Deactivate printer; jobs pruned",
    offline: "READ_ONLY",
    security: "Loopback-only print bridge",
    fingerprinted: false,
  },
  {
    id: "audit-records",
    module: "Security",
    storage: ["state:auditEvents", "payments:auditEvents", "audit_events", "local_audit_log"],
    ownership: "APPEND_ONLY",
    writer: "Each side writes its own; the cloud keeps the commit audit of replayed commands",
    readers: "Administrators",
    direction: "BOTH_APPEND",
    conflict: "IMMUTABLE_COMPENSATE",
    versioning: "Append-only",
    retention: "Seven years (financial audit)",
    deletion: "Never",
    offline: "READ_WRITE",
    security: "No credentials or payment instrument data",
    fingerprinted: false,
  },
  {
    id: "sync-infrastructure",
    module: "Hybrid synchronisation",
    storage: [
      "domain_events",
      "sync_devices",
      "hybrid_ingested_commands",
      "hybrid_branch_authority",
      "local_outbound_commands",
      "local_inbound_events",
      "local_sessions",
      "local_backups",
    ],
    ownership: "LOCAL_ONLY",
    writer: "Each side's synchronisation engine for its own bookkeeping",
    readers: "Diagnostics and support",
    direction: "NONE",
    conflict: "NONE",
    versioning: "Sequences and checkpoints",
    retention: "Events: until every active installation acknowledged and the minimum age passed",
    deletion: "Pruned by retention; never while needed by an active device",
    offline: "READ_WRITE",
    security: "Credentials hashed; tokens never logged",
    fingerprinted: false,
  },
];

/** The entry that governs a stored entity type or table, if any. */
export function ownershipOf(storage: string) {
  return dataOwnershipMatrix.find((entry) => entry.storage.includes(storage));
}

/** Entity types whose replayed records are fingerprinted against the till's. */
export const fingerprintedEntityTypes: ReadonlySet<string> = new Set(
  dataOwnershipMatrix
    .filter((entry) => entry.fingerprinted)
    .flatMap((entry) => entry.storage.filter((name) => name.includes(":"))),
);

/** Every transaction-state entity type the authoritative repository can persist. */
export function catalogueEntityTypes() {
  return Object.keys(domainEventCatalogue);
}
