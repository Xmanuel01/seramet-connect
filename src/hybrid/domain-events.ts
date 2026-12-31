import { z } from "zod";

/**
 * Hybrid Phase 2 domain event contract (docs/hybrid/phase-2/EVENT_CATALOGUE.md).
 *
 * Events are derived from the authoritative transaction commit itself: every business record
 * that a commit creates, changes or removes yields exactly one event, written in the same
 * database transaction as the change. A business action therefore can never publish its event
 * twice, and an event can never exist without its committed change.
 *
 * Events are notifications for synchronisation, not commands: replaying one never runs the
 * business operation again. They carry references and state transitions only, never a copy of
 * the record (no amounts, customer details, credentials or payment instrument data).
 */
export const DOMAIN_EVENT_SCHEMA_VERSION = 1;

export const domainEventChanges = ["created", "status_changed", "updated", "removed"] as const;
export type DomainEventChange = (typeof domainEventChanges)[number];

type CatalogueEntry = {
  /** Stable aggregate name used in event types; never renamed once published. */
  aggregateType: string;
  /** Module that owns the record's business rules. */
  owner: string;
};

/**
 * Every transaction-state collection that is persisted by the authoritative repository.
 * Adding a collection to the repository without adding it here fails the catalogue test, so a
 * new record type can never be committed without a defined event contract.
 */
export const domainEventCatalogue: Readonly<Record<string, CatalogueEntry>> = {
  "state:orders": { aggregateType: "pos.order", owner: "POS and order management" },
  "state:bills": { aggregateType: "finance.invoice", owner: "Finance and accounting" },
  "state:paymentIntents": { aggregateType: "payments.intent", owner: "Payments" },
  "state:payments": { aggregateType: "payments.payment", owner: "Payments" },
  "state:receipts": { aggregateType: "finance.receipt", owner: "Finance and accounting" },
  "state:marketplaceReceivables": {
    aggregateType: "marketplace.receivable",
    owner: "Delivery and marketplace",
  },
  "state:marketplaceCharges": {
    aggregateType: "marketplace.charge",
    owner: "Delivery and marketplace",
  },
  "state:productionAmendments": {
    aggregateType: "kitchen.production_amendment",
    owner: "Kitchen and bar",
  },
  "state:kitchenPrintObligations": { aggregateType: "kitchen.ticket", owner: "Kitchen and bar" },
  "state:externalTransactions": {
    aggregateType: "payments.external_transaction",
    owner: "Payments",
  },
  "state:reconciliationMatches": {
    aggregateType: "payments.reconciliation_match",
    owner: "Payments",
  },
  "state:journalEntries": {
    aggregateType: "finance.journal_entry",
    owner: "Finance and accounting",
  },
  "state:cashDrawers": { aggregateType: "payments.cash_drawer", owner: "Payments" },
  "state:refunds": { aggregateType: "payments.refund_request", owner: "Payments" },
  "state:inventory": { aggregateType: "inventory.item", owner: "Inventory and procurement" },
  "state:recipes": { aggregateType: "kitchen.recipe", owner: "Kitchen and bar" },
  "state:stockMovements": {
    aggregateType: "inventory.stock_movement",
    owner: "Inventory and procurement",
  },
  "state:purchaseOrders": {
    aggregateType: "procurement.purchase_order",
    owner: "Inventory and procurement",
  },
  "state:wastageRecords": {
    aggregateType: "inventory.wastage",
    owner: "Inventory and procurement",
  },
  "state:breakageRecords": {
    aggregateType: "inventory.breakage",
    owner: "Inventory and procurement",
  },
  "state:employees": { aggregateType: "workforce.employee", owner: "Workforce" },
  "state:attendanceRecords": { aggregateType: "workforce.attendance", owner: "Workforce" },
  "state:costControlSnapshots": {
    aggregateType: "finance.cost_control_snapshot",
    owner: "Finance and accounting",
  },
  "payments:accounts": { aggregateType: "payments.account", owner: "Payments" },
  "payments:intents": { aggregateType: "payments.collection_intent", owner: "Payments" },
  "payments:transactions": { aggregateType: "payments.transaction", owner: "Payments" },
  "payments:allocations": { aggregateType: "payments.allocation", owner: "Payments" },
  "payments:collections": { aggregateType: "payments.collection", owner: "Payments" },
  "payments:drawerSessions": { aggregateType: "payments.drawer_session", owner: "Payments" },
  "payments:cashMovements": { aggregateType: "payments.cash_movement", owner: "Payments" },
  "payments:cashRequests": { aggregateType: "payments.cash_request", owner: "Payments" },
  "payments:overpayments": { aggregateType: "payments.overpayment", owner: "Payments" },
  "payments:tipPayouts": { aggregateType: "payments.tip_payout", owner: "Payments" },
  "payments:bankTransactions": { aggregateType: "payments.bank_transaction", owner: "Payments" },
  "payments:settlementBatches": {
    aggregateType: "payments.settlement_batch",
    owner: "Payments",
  },
  "payments:settlementLines": { aggregateType: "payments.settlement_line", owner: "Payments" },
  "payments:reconciliationSessions": {
    aggregateType: "payments.reconciliation_session",
    owner: "Payments",
  },
  "payments:reconciliationRules": {
    aggregateType: "payments.reconciliation_rule",
    owner: "Payments",
  },
  "payments:matches": { aggregateType: "payments.match", owner: "Payments" },
  "payments:exceptions": { aggregateType: "payments.exception", owner: "Payments" },
  "payments:custodyObligations": {
    aggregateType: "delivery.custody_obligation",
    owner: "Delivery and marketplace",
  },
  "payments:custodyMovements": {
    aggregateType: "delivery.custody_movement",
    owner: "Delivery and marketplace",
  },
  "payments:refunds": { aggregateType: "payments.refund", owner: "Payments" },
  "payments:disputes": { aggregateType: "payments.dispute", owner: "Payments" },
  "payments:journals": {
    aggregateType: "finance.payment_journal",
    owner: "Finance and accounting",
  },
  "payments:dayCloses": { aggregateType: "finance.day_close", owner: "Finance and accounting" },
  "payments:closingPolicies": {
    aggregateType: "finance.closing_policy",
    owner: "Finance and accounting",
  },
  "payments:storedValueAccounts": {
    aggregateType: "payments.stored_value_account",
    owner: "Payments",
  },
  "payments:customerAccounts": {
    aggregateType: "finance.customer_account",
    owner: "Finance and accounting",
  },
  "payments:customerAccountEntries": {
    aggregateType: "finance.customer_account_entry",
    owner: "Finance and accounting",
  },
  "payments:fraudFlags": { aggregateType: "payments.fraud_flag", owner: "Payments" },
};

/**
 * Persisted by the repository but deliberately not published: the root marker carries no
 * business state, and audit records are already written to audit_events by the same commit.
 */
export const unpublishedEntityTypes: readonly string[] = [
  "state:root",
  "state:auditEvents",
  "payments:auditEvents",
];

const identifier = z.string().min(1).max(200);
const isoTime = z.string().refine((value) => Number.isFinite(Date.parse(value)), "ISO time");

export const domainEventPayloadSchema = z
  .object({
    change: z.enum(domainEventChanges),
    status: z.string().max(80).optional(),
    previousStatus: z.string().max(80).optional(),
    businessDate: z.string().max(40).optional(),
    /** SHA-256 of the record as committed; absent for a removal. Lets a consumer prove it
     * fetched the exact version an event refers to. */
    recordHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();
export type DomainEventPayload = z.infer<typeof domainEventPayloadSchema>;

/** One event as derived in memory, before the database assigns its stream position. */
export const pendingDomainEventSchema = z
  .object({
    id: z.string().uuid(),
    type: z.string().regex(/^[a-z]+\.[a-z_]+\.(created|status_changed|updated|removed)$/),
    schemaVersion: z.literal(DOMAIN_EVENT_SCHEMA_VERSION),
    aggregateType: z.string().regex(/^[a-z]+\.[a-z_]+$/),
    aggregateId: identifier,
    aggregateVersion: z.number().int().nonnegative(),
    branchId: identifier.optional(),
    payloadJson: z.string().max(2_048),
    payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type PendingDomainEvent = z.infer<typeof pendingDomainEventSchema>;

/** An event as stored and served to synchronisation consumers. */
export const domainEventSchema = z
  .object({
    sequence: z.number().int().positive(),
    id: z.string().uuid(),
    type: z.string(),
    schemaVersion: z.number().int().positive(),
    aggregateType: z.string(),
    aggregateId: identifier,
    aggregateVersion: z.number().int().nonnegative(),
    branchId: identifier.nullable(),
    commitRevision: z.number().int().positive(),
    command: z.string(),
    correlationId: z.string(),
    causationId: z.string(),
    occurredAt: isoTime,
    payload: domainEventPayloadSchema,
    payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type DomainEvent = z.infer<typeof domainEventSchema>;

/** A committed record as the repository sees it: before and after one commit. */
export type RecordSnapshot = {
  branchId?: string | null;
  businessDate?: string | null;
  status?: string | null;
  payloadJson: string;
  version: number;
};

export type RecordChange = {
  entityType: string;
  entityId: string;
  before?: RecordSnapshot;
  after?: Omit<RecordSnapshot, "version">;
};

export function catalogueEntry(entityType: string) {
  return domainEventCatalogue[entityType];
}

/** Logs a record that gets no event; the business commit itself still goes ahead. */
function skipDomainEvent(entityType: string, reason: string) {
  console.warn(`Hybrid domain event skipped for ${entityType.slice(0, 80)}: ${reason}`);
}

/**
 * Derives one event per changed record, in the order the repository writes them. Records
 * whose stored payload is unchanged produce nothing. This runs inside the business commit, so
 * a record that cannot be described by a valid event (an entity type outside the catalogue,
 * an over-long id, a field over its limit) is skipped and logged rather than failing every
 * commit of the restaurant; the catalogue test keeps every persisted collection covered.
 * Every event that is emitted still passes the event schema.
 */
export async function deriveDomainEvents(changes: readonly RecordChange[]) {
  const events: PendingDomainEvent[] = [];
  for (const change of changes) {
    if (unpublishedEntityTypes.includes(change.entityType)) continue;
    const entry = catalogueEntry(change.entityType);
    if (!entry) {
      skipDomainEvent(change.entityType, "no domain event contract");
      continue;
    }
    const { before, after } = change;
    if (!before && !after) continue;
    if (before && after && before.payloadJson === after.payloadJson) continue;
    const kind: DomainEventChange = !before
      ? "created"
      : !after
        ? "removed"
        : (before.status ?? null) !== (after.status ?? null)
          ? "status_changed"
          : "updated";
    const status = after?.status ?? undefined;
    const previousStatus = kind === "status_changed" ? (before?.status ?? undefined) : undefined;
    const businessDate = (after ?? before)?.businessDate ?? undefined;
    const payload: DomainEventPayload = {
      change: kind,
      ...(status ? { status } : {}),
      ...(previousStatus ? { previousStatus } : {}),
      ...(businessDate ? { businessDate } : {}),
      ...(after ? { recordHash: await sha256Hex(after.payloadJson) } : {}),
    };
    const parsedPayload = domainEventPayloadSchema.safeParse(payload);
    if (!parsedPayload.success) {
      skipDomainEvent(change.entityType, "payload outside the event contract");
      continue;
    }
    const payloadJson = JSON.stringify(parsedPayload.data);
    const branchId = (after?.branchId ?? before?.branchId) || undefined;
    const event = pendingDomainEventSchema.safeParse({
      id: crypto.randomUUID(),
      type: `${entry.aggregateType}.${kind}`,
      schemaVersion: DOMAIN_EVENT_SCHEMA_VERSION,
      aggregateType: entry.aggregateType,
      aggregateId: change.entityId,
      // Matches authoritative_records.version after the commit: inserts start at 1 and each
      // update adds 1. A removal keeps the last version so consumers can order it.
      aggregateVersion: !before ? 1 : after ? before.version + 1 : before.version,
      ...(branchId ? { branchId } : {}),
      payloadJson,
      payloadHash: await sha256Hex(payloadJson),
    });
    if (!event.success) {
      skipDomainEvent(change.entityType, "identifiers outside the event contract");
      continue;
    }
    events.push(event.data);
  }
  return events;
}

/** Stored row as read back from domain_events. */
export type DomainEventRow = {
  sequence: number;
  id: string;
  branch_id: string | null;
  event_type: string;
  schema_version: number;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: number;
  commit_revision: number;
  command: string;
  correlation_id: string;
  causation_id: string;
  occurred_at: string;
  payload_json: string;
  payload_hash: string;
};

/** Converts a stored row, verifying its payload hash: a row that fails is never served. */
export async function domainEventFromRow(row: DomainEventRow): Promise<DomainEvent> {
  if ((await sha256Hex(row.payload_json)) !== row.payload_hash)
    throw new Error(`Domain event ${row.sequence} failed its integrity check`);
  return domainEventSchema.parse({
    sequence: Number(row.sequence),
    id: row.id,
    type: row.event_type,
    schemaVersion: Number(row.schema_version),
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    aggregateVersion: Number(row.aggregate_version),
    branchId: row.branch_id ?? null,
    commitRevision: Number(row.commit_revision),
    command: row.command,
    correlationId: row.correlation_id,
    causationId: row.causation_id,
    occurredAt: row.occurred_at,
    payload: JSON.parse(row.payload_json),
    payloadHash: row.payload_hash,
  });
}

export async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
