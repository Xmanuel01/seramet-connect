import {
  applyServerMutation,
  mutationOrderId,
  type IdempotencyRecord,
  type ProviderWebhookEvent,
  type StateRecordRef,
  type TransactionMutationCommit,
  type TransactionMutationResult,
  type TransactionRepository,
} from "@/lib/seramet-repository";
import { withCachedSchemaCheck } from "@/server/database/schema-check-cache";
import {
  createEmptyTransactionState,
  normalizeTransactionState,
  transactionRecordIdNamespace,
  type TransactionLine,
  type TransactionState,
} from "@/lib/transaction-engine";
import type { ServerActor } from "@/lib/seramet-auth";
import { emptyPaymentOperationsState, projectDirectCollection } from "@/payments/payment-state";
import type { D1Database, D1PreparedStatement } from "@/server/database/d1";
import { DatabaseSerializationError, ServerOperationError } from "@/server/errors";
import {
  drawerVarianceJournalStatements,
  isStandardLiability,
  isTillPayout,
  standardLiabilityAccount,
  tillPayoutJournalStatements,
} from "@/server/database/till-payout-ledger";
import { invoiceLineRows } from "@/server/database/invoice-lines";
import type { RealtimeEvent } from "@/server/realtime";
import { saleCountStatements } from "@/item-counts/sale-counts";
import { notifyRealtimeHub, type RealtimeHubNamespace } from "@/server/realtime-hub";
import { authoritativeBusinessDate } from "@/server/business-date";
import { QUANTITY_SCALE, quantityCostMinor } from "@/inventory/quantity";
import { parseMajorAmount } from "@/payments/money";
import { LoyaltyValueService } from "@/crm/loyalty-value-service";
import {
  getConfigurationRepository,
  PlatformConfigurationError,
} from "@/platform/repositories/configuration-repository";
import { CURRENT_SCHEMA_VERSION } from "@/server/database/schema-version";
import { orderStationRows, type StationReference } from "@/server/database/order-station-status";
import { PosInvoiceLedger } from "@/server/database/pos-invoice-ledger";
import { transactionFollowupJob, type TransactionFollowup } from "@/lib/transaction-followup";
import { deriveDomainEvents, type RecordChange, type RecordSnapshot } from "@/hybrid/domain-events";
import { withReplayContext } from "@/hybrid/replay-context";
import type { RecordKeys } from "@/lib/transaction-state-changes";
import {
  commandRecordsCheck,
  DAY_MS,
  isSelectiveCommand,
  type CommandNotes,
  lastNumbers,
  LINKED,
  NAMEABLE,
  referencesIn,
  selectCommandRecords,
  unusualCodes,
} from "@/server/database/command-records";
import { commandRecordQuery } from "@/server/database/command-record-query";
import { commandTargetIds } from "@/lib/command-rebase";

const ROOT_ENTITY = "state:root";
const IDEMPOTENCY_ENTITY = "system:api-idempotency";
const PROVIDER_EVENT_ENTITY = "system:provider-event";

export const transactionCollections = [
  "orders",
  "bills",
  "paymentIntents",
  "payments",
  "receipts",
  "marketplaceReceivables",
  "marketplaceCharges",
  "productionAmendments",
  "kitchenPrintObligations",
  "externalTransactions",
  "reconciliationMatches",
  "journalEntries",
  "cashDrawers",
  "refunds",
  "auditEvents",
  "inventory",
  "recipes",
  "stockMovements",
  "purchaseOrders",
  "wastageRecords",
  "breakageRecords",
  "employees",
  "attendanceRecords",
  "costControlSnapshots",
] as const;

export const paymentCollections = [
  "accounts",
  "intents",
  "transactions",
  "allocations",
  "collections",
  "drawerSessions",
  "cashMovements",
  "cashRequests",
  "overpayments",
  "tipPayouts",
  "bankTransactions",
  "settlementBatches",
  "settlementLines",
  "reconciliationSessions",
  "reconciliationRules",
  "matches",
  "exceptions",
  "custodyObligations",
  "custodyMovements",
  "refunds",
  "disputes",
  "journals",
  "dayCloses",
  "closingPolicies",
  "storedValueAccounts",
  "customerAccounts",
  "customerAccountEntries",
  "auditEvents",
  "fraudFlags",
] as const;

const ROW_COLUMNS = `entity_type, entity_id, branch_id, business_date, status, payload_json,
                version, created_at, updated_at`;

// ---- Working set: the tenant's open and recent records -------------------------------------
//
// A row is in the working set when it belongs to a small collection that is always read
// whole, or its status is not terminal, or it was dated or written inside the lookback window.
// A status this table does not name counts as open, so a new status is never dropped; rows
// with no status at all (payments, receipts, audit events, journals, movements, entries) are
// in by date only.

/** Collections that stay small, read whole. */
const ALWAYS_LOADED_ENTITIES = [
  ROOT_ENTITY,
  "state:inventory",
  "state:recipes",
  "state:employees",
  "payments:accounts",
  "payments:closingPolicies",
  "payments:reconciliationRules",
  "payments:storedValueAccounts",
  "payments:customerAccounts",
] as const;

/** Statuses after which a record needs no more work; such a row is in only while recent. */
const TERMINAL_STATUSES: Record<string, readonly string[]> = {
  "state:orders": ["PAID", "CANCELLED", "REFUNDED"],
  "state:bills": ["PAID", "VOID", "MERGED", "SPLIT"],
  "state:paymentIntents": ["SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED"],
  "state:kitchenPrintObligations": ["BRIDGE_ACCEPTED", "BYPASSED"],
  "state:marketplaceReceivables": ["SETTLED", "CANCELLED"],
  "state:reconciliationMatches": ["APPROVED", "REJECTED"],
  "state:journalEntries": ["POSTED", "REVERSED"],
  "state:cashDrawers": ["APPROVED"],
  "state:refunds": ["REJECTED", "COMPLETED"],
  "state:purchaseOrders": ["RECEIVED", "CANCELLED"],
  "state:wastageRecords": ["APPROVED", "REJECTED"],
  "state:breakageRecords": ["APPROVED", "REJECTED"],
  "state:attendanceRecords": ["PRESENT", "LATE", "ABSENT", "OFF", "ON_LEAVE"],
  "payments:intents": ["CONFIRMED", "FAILED", "CANCELLED", "EXPIRED", "REFUNDED"],
  "payments:transactions": [
    "CONFIRMED",
    "MANUALLY_CONFIRMED",
    "NOT_FOUND",
    "AMOUNT_MISMATCH",
    "ALREADY_USED",
    "FAILED",
    "REVERSED",
  ],
  "payments:drawerSessions": ["CLOSED", "APPROVED"],
  "payments:bankTransactions": ["MATCHED", "DUPLICATE", "IGNORED"],
  "payments:settlementBatches": ["POSTED", "REVERSED"],
  "payments:reconciliationSessions": ["COMPLETE", "REVERSED"],
  "payments:matches": ["APPROVED", "REJECTED", "REVERSED"],
  "payments:exceptions": ["RESOLVED", "IGNORED"],
  "payments:custodyObligations": ["REMITTED", "CANCELLED"],
  "payments:refunds": ["CONFIRMED", "FAILED", "REJECTED"],
  "payments:disputes": ["WON", "LOST", "CLOSED"],
  "payments:journals": ["POSTED", "REVERSED"],
  "payments:dayCloses": ["CLOSED"],
  "payments:fraudFlags": ["RESOLVED"],
  "payments:cashRequests": ["APPROVED", "REJECTED", "CANCELLED"],
  "payments:overpayments": ["SETTLED", "REVERSED"],
};

/** Covers the current and the previous business day in any time zone. */
const WORKING_SET_LOOKBACK_MS = 48 * 60 * 60 * 1_000;

const sqlList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");

// The first two conditions are exactly the predicate of idx_authoritative_records_working_set
// (migration 0039), which is what lets the planner use that index. The last condition keeps
// confirmed money that is not yet applied to a bill: it still waits for a person, however old.
// Binds: tenant, earliest business date, earliest update time.
const WORKING_SET_SQL = `SELECT ${ROW_COLUMNS}
         FROM authoritative_records
         WHERE tenant_id = ? AND (entity_type LIKE 'state:%' OR entity_type LIKE 'payments:%')
           AND (entity_type IN (${sqlList(ALWAYS_LOADED_ENTITIES)})
             OR business_date >= ?
             OR updated_at >= ?
${Object.entries(TERMINAL_STATUSES)
  .map(
    ([entityType, statuses]) =>
      `             OR (entity_type = '${entityType}' AND status NOT IN (${sqlList(statuses)}))`,
  )
  .join("\n")}
             OR (entity_type = 'payments:transactions'
                 AND status IN ('CONFIRMED', 'MANUALLY_CONFIRMED')
                 AND CAST(json_extract(payload_json, '$.unallocatedAmountMinor') AS NUMERIC) > 0))`;

// ---- By-id reads: a record and what it links to -------------------------------------------

/** Records found by an id held inside their payload, checked exactly after the read. */
const REVERSE_LINKS = {
  billsOfOrder: {
    entityType: "state:bills",
    matches: (value: Record<string, unknown>, id: string) =>
      Array.isArray(value["orderIds"]) && value["orderIds"].includes(id),
  },
  paymentsOfBill: {
    entityType: "state:payments",
    matches: (value: Record<string, unknown>, id: string) => value["invoiceId"] === id,
  },
  receiptsOfBill: {
    entityType: "state:receipts",
    matches: (value: Record<string, unknown>, id: string) => value["invoiceId"] === id,
  },
} as const;

type ReverseLink = keyof typeof REVERSE_LINKS;

/** Longest receipt read back from a commit. Older ones hold a full copy of the state. */
const MAX_RECEIPT_LENGTH = 16_384;
/** Leaves room in the receipt for the rest of it. */
const MAX_CHANGED_LENGTH = 15_000;
/** Further behind than this, or with more to send, a screen simply gets a full copy. */
const MAX_REVISIONS_BEHIND = 50;
const MAX_CHANGED_RECORDS = 600;

/** A linked record can be stamped a moment before the one it names, within the same command. */
const LINK_SLACK_MS = 60_000;
/** More ids or codes than this, or more rounds, and a command reads everything instead. */
const MAX_COMMAND_IDS = 150;
const MAX_COMMAND_READS = 8;
const MAX_SELECTIVE_ATTEMPTS = 2;

/** A known stale revision is not evidence that the selective record set was incomplete. */
class SelectiveRevisionConflict extends ServerOperationError {
  constructor() {
    super(
      "CONFLICT",
      409,
      "Authoritative state changed concurrently; reload and retry the command",
    );
  }
}

/** Keys or links per query, well inside every driver's bind limit. */
const LOOKUP_CHUNK = 40;
/** Links are at most three steps deep (receipt, bill, order, the order's bill). */
const MAX_LINK_PASSES = 4;

type AuthoritativeRow = {
  entity_type: string;
  entity_id: string;
  branch_id: string | null;
  business_date: string | null;
  status: string | null;
  payload_json: string;
  version: number;
  created_at: string;
  updated_at: string;
};

const rowKey = (row: { entity_type: string; entity_id: string }) =>
  `${row.entity_type}:${row.entity_id}`;

type RevisionRow = { revision: number };

type StateSnapshot = { revision: number; rows: AuthoritativeRow[] };

type PersistedEntity = {
  entityType: string;
  entityId: string;
  branchId?: string;
  businessDate?: string;
  status?: string;
  payloadJson: string;
  createdAt: string;
  updatedAt: string;
};

export class D1AuthoritativeTransactionRepository implements TransactionRepository {
  readonly authoritative = true;
  private readonly verifiedTenants = new Set<string>();
  // The tenant's state rows as last read in this request, with the revision read just before
  // them. Every write to state rows goes through persistState, which bumps the revision in the
  // same transaction, so while a fresh revision read still returns that number the rows are
  // exactly the rows at that revision and need not be read again.
  private readonly snapshots = new Map<string, StateSnapshot>();
  // The last selection made, so a request that checks a command and then commits it selects once.
  private lastSelection?: {
    rows: AuthoritativeRow[];
    payload: unknown;
    result: ReturnType<typeof selectCommandRecords<AuthoritativeRow>>;
  };
  // The last partial read made for a command, used again when the same request commits it.
  private lastCommandRead?: {
    tenantId: string;
    payload: unknown;
    revision: number;
    rows: AuthoritativeRow[];
  };
  // Tenants whose last read through this repository was partial (working set or by id). A
  // state built from such a read lacks the rows outside it, and saving it would delete them.
  private readonly partialReads = new Set<string>();

  constructor(
    private readonly db: D1Database,
    private readonly options: {
      requireInvoiceLedger?: boolean;
      realtimeHub?: RealtimeHubNamespace;
    } = {},
  ) {}

  async migrate() {
    let row: { version: number | null } | null;
    try {
      row = await this.db
        .prepare("SELECT MAX(version) AS version FROM schema_migrations")
        .first<{ version: number | null }>();
    } catch {
      throw new ServerOperationError(
        "DATABASE_UNAVAILABLE",
        503,
        "Authoritative schema is unavailable; run versioned migrations before startup",
      );
    }
    if ((row?.version ?? 0) < CURRENT_SCHEMA_VERSION) {
      throw new ServerOperationError(
        "DATABASE_UNAVAILABLE",
        503,
        `Database schema ${row?.version ?? 0} is behind required version ${CURRENT_SCHEMA_VERSION}`,
      );
    }
  }

  async loadState(tenantId: string) {
    await this.assertTenant(tenantId);
    const snapshot = await this.currentSnapshot(tenantId);
    this.partialReads.delete(tenantId);
    return reconstructState(tenantId, snapshot.rows);
  }

  /**
   * The tenant's open and recent records (see WORKING_SET_SQL) instead of its whole history.
   * Read-only: nothing here feeds a write. Commits and saves still read every row, and the
   * snapshot cache they share is not touched.
   */
  async loadWorkingSet(tenantId: string, now = new Date()) {
    await this.assertTenant(tenantId);
    const cutoff = new Date(now.getTime() - WORKING_SET_LOOKBACK_MS).toISOString();
    const result = await this.db
      .prepare(WORKING_SET_SQL)
      .bind(tenantId, cutoff.slice(0, 10), cutoff)
      .all<AuthoritativeRow>();
    this.partialReads.add(tenantId);
    return reconstructState(tenantId, result.results ?? []);
  }

  /**
   * What the till, tables and stock screens show: the working set, the bills of every open order
   * however old (an order without one counts as not billed), and the last numbers used.
   * Undefined when those numbers are not on hand; the caller then reads everything. Read-only.
   */
  async loadOpenRecords(tenantId: string, now = new Date()) {
    const { notes } = await this.readCommandNotes(tenantId);
    if (!notes) return undefined;
    const cutoff = new Date(now.getTime() - WORKING_SET_LOOKBACK_MS).toISOString();
    const result = await this.db
      .prepare(WORKING_SET_SQL)
      .bind(tenantId, cutoff.slice(0, 10), cutoff)
      .all<AuthoritativeRow>();
    const rows = new Map((result.results ?? []).map((row) => [rowKey(row), row]));
    const billed = new Set<unknown>();
    const open: string[] = [];
    for (const row of rows.values()) {
      if (row.entity_type === "state:bills") {
        const orderIds = parseObject(row.payload_json)["orderIds"];
        if (Array.isArray(orderIds)) orderIds.forEach((id) => billed.add(id));
      } else if (
        row.entity_type === "state:orders" &&
        !TERMINAL_STATUSES["state:orders"]!.includes(row.status ?? "")
      )
        open.push(row.entity_id);
    }
    const numbers = Object.entries(notes.lastNumbers).flatMap(([entityType, ids]) =>
      ids.map((entityId) => ({ entityType, entityId })),
    );
    const extra = await Promise.all([
      this.loadRowsByKey(
        tenantId,
        numbers.filter((key) => !rows.has(`${key.entityType}:${key.entityId}`)),
      ),
      this.loadRowsByLink(
        tenantId,
        open.filter((id) => !billed.has(id)).map((id) => ({ link: "billsOfOrder" as const, id })),
      ),
    ]);
    for (const row of extra.flat()) rows.set(rowKey(row), row);
    this.partialReads.add(tenantId);
    return reconstructState(tenantId, [...rows.values()]);
  }

  /**
   * Hybrid Phase 3 bootstrap: one keyset page of the working set (the same rows `loadWorkingSet`
   * reads) restricted to one branch and its restaurant-wide records, as stored rows with their
   * versions. Read-only.
   */
  async loadWorkingSetRowsPage(input: {
    tenantId: string;
    branchId: string;
    after: { entityType: string; entityId: string } | null;
    limit: number;
    now?: Date;
  }) {
    await this.assertTenant(input.tenantId);
    const now = input.now ?? new Date();
    const cutoff = new Date(now.getTime() - WORKING_SET_LOOKBACK_MS).toISOString();
    const after = input.after
      ? ` AND (ws.entity_type > ? OR (ws.entity_type = ? AND ws.entity_id > ?))`
      : "";
    const result = await this.db
      .prepare(
        `SELECT ws.* FROM (${WORKING_SET_SQL}) ws
         WHERE (ws.branch_id = ? OR ws.branch_id IS NULL)${after}
         ORDER BY ws.entity_type, ws.entity_id LIMIT ?`,
      )
      .bind(
        input.tenantId,
        cutoff.slice(0, 10),
        cutoff,
        input.branchId,
        ...(input.after
          ? [input.after.entityType, input.after.entityType, input.after.entityId]
          : []),
        input.limit,
      )
      .all<AuthoritativeRow>();
    return result.results ?? [];
  }

  /** Hybrid Phase 3 event application: stored rows by key, limited to one branch. Read-only. */
  async loadBranchRowsByKey(
    tenantId: string,
    branchId: string,
    keys: Array<{ entityType: string; entityId: string }>,
  ) {
    await this.assertTenant(tenantId);
    const rows = await this.loadRowsByKey(tenantId, keys);
    return rows.filter((row) => row.branch_id === null || row.branch_id === branchId);
  }

  /**
   * Only the named records and the records they link to, read by key however old they are:
   * a kitchen ticket's order; a receipt's bill, order and payments; a bill's orders, payments
   * and receipts; an order's bills. Read-only, like the working set.
   */
  async loadRecords(tenantId: string, refs: StateRecordRef[]) {
    await this.assertTenant(tenantId);
    const rows = new Map<string, AuthoritativeRow>();
    const askedKeys = new Set<string>();
    const askedLinks = new Set<string>();
    let keys = refs.map((ref) => ({ entityType: `state:${ref.collection}`, entityId: ref.id }));
    let links: Array<{ link: ReverseLink; id: string }> = [];
    for (let pass = 0; pass < MAX_LINK_PASSES && (keys.length || links.length); pass += 1) {
      const newKeys = keys.filter((key) => {
        const id = `${key.entityType}:${key.entityId}`;
        if (!key.entityId || rows.has(id) || askedKeys.has(id)) return false;
        askedKeys.add(id);
        return true;
      });
      const newLinks = links.filter((item) => {
        const id = `${item.link}:${item.id}`;
        if (!item.id || askedLinks.has(id)) return false;
        askedLinks.add(id);
        return true;
      });
      const [byKey, byLink] = await Promise.all([
        this.loadRowsByKey(tenantId, newKeys),
        this.loadRowsByLink(tenantId, newLinks),
      ]);
      keys = [];
      links = [];
      for (const row of [...byKey, ...byLink]) {
        const id = `${row.entity_type}:${row.entity_id}`;
        if (rows.has(id)) continue;
        rows.set(id, row);
        const value = parseObject(row.payload_json);
        const order = (entityId: unknown) =>
          keys.push({ entityType: "state:orders", entityId: stringValue(entityId) ?? "" });
        if (row.entity_type === "state:kitchenPrintObligations") order(value["orderId"]);
        if (row.entity_type === "state:receipts") {
          const invoiceId = stringValue(value["invoiceId"]) ?? "";
          order(value["orderId"]);
          keys.push({ entityType: "state:bills", entityId: invoiceId });
          links.push({ link: "paymentsOfBill", id: invoiceId });
        }
        if (row.entity_type === "state:bills") {
          if (Array.isArray(value["orderIds"])) value["orderIds"].forEach(order);
          links.push({ link: "paymentsOfBill", id: row.entity_id });
          links.push({ link: "receiptsOfBill", id: row.entity_id });
        }
        if (row.entity_type === "state:orders")
          links.push({ link: "billsOfOrder", id: row.entity_id });
      }
    }
    this.partialReads.add(tenantId);
    return reconstructState(tenantId, [...rows.values()]);
  }

  async saveState(
    state: TransactionState,
    actor: ServerActor,
    reason: string,
    options?: { expectedRevision?: number },
  ) {
    if (state.tenantId !== actor.tenantId) {
      throw new ServerOperationError(
        "TENANT_SCOPE_VIOLATION",
        403,
        "Cross-tenant state write denied",
      );
    }
    // saveState replaces the tenant's state with the one given, deleting rows it leaves out.
    if (this.partialReads.has(actor.tenantId)) {
      throw new ServerOperationError(
        "CONFLICT",
        409,
        "A partial read of the transaction state cannot be saved; load the full state first",
      );
    }
    await this.persistState({
      state,
      actor,
      action: "SERVER_STATE_COMMAND",
      idempotencyKey: `server:${crypto.randomUUID()}`,
      requestHash: await sha256(JSON.stringify({ reason, state })),
      correlationId: crypto.randomUUID(),
      reason,
      ...(options?.expectedRevision !== undefined
        ? { requiredBaseRevision: options.expectedRevision }
        : {}),
      writer: { kind: "system" },
    }).catch((error: unknown) => {
      throw error instanceof HybridWriterFenced ? error.asOperationError() : error;
    });
  }

  async loadStateWithRevision(tenantId: string) {
    const { state, revision } = await this.loadStateAtStableRevision(tenantId);
    // A full read, like loadState: a save may follow it.
    this.partialReads.delete(tenantId);
    return { state, revision };
  }

  async commitMutation(input: TransactionMutationCommit): Promise<TransactionMutationResult> {
    const cached = await this.readMutationCommit(input.actor.tenantId, input.idempotencyKey);
    if (cached) {
      if (cached.requestHash !== input.requestHash || cached.actorId !== input.actor.id) {
        throw new ServerOperationError(
          "DUPLICATE",
          409,
          "Idempotency key was already used for a different request",
        );
      }
      return { ...(await this.replayState(input.actor.tenantId, cached)), duplicate: true };
    }

    if (input.changesOnly) {
      for (let attempt = 0; attempt < MAX_SELECTIVE_ATTEMPTS; attempt += 1) {
        try {
          const result = await this.commitOnCommandRead(input);
          if (result) return result;
          break;
        } catch (error) {
          if (!(error instanceof SelectiveRevisionConflict)) {
            // An incomplete selection or uncertain failure still uses the full path.
            commandRecordsCheck.fellBack?.(input.action, error);
            break;
          }
          // A competing writer may have committed this same request. Never repeat its effects.
          const duplicate = await this.readMutationCommit(
            input.actor.tenantId,
            input.idempotencyKey,
          );
          if (duplicate) {
            if (duplicate.requestHash !== input.requestHash || duplicate.actorId !== input.actor.id)
              throw new ServerOperationError(
                "DUPLICATE",
                409,
                "Idempotency key was already used for a different request",
              );
            return {
              ...(await this.replayState(input.actor.tenantId, duplicate)),
              duplicate: true,
            };
          }
          // With a client revision there is no permission to rebase here. Without one,
          // retry the targeted read once; do not fetch the whole history just because
          // another writer won the race.
          if (input.expectedRevision !== undefined || attempt + 1 >= MAX_SELECTIVE_ATTEMPTS)
            throw error;
        }
      }
    }

    const { rows, revision: baseRevision } = await this.loadRowsAtStableRevision(
      input.actor.tenantId,
    );
    if (input.expectedRevision !== undefined && input.expectedRevision !== baseRevision) {
      throw new ServerOperationError(
        "CONFLICT",
        409,
        "Authoritative state changed concurrently; reload and retry the command",
      );
    }
    try {
      if (worksOnSelection(input)) {
        if (commandRecordsCheck.verifyRead && !input.changesOnly) {
          const { revision, notes } = await this.readCommandNotes(input.actor.tenantId);
          const read = await this.readForCommand(
            input.actor.tenantId,
            input.payload,
            revision,
            notes,
          );
          if (read && revision === baseRevision)
            await this.compareReads(
              input,
              revision,
              this.selectRecords(read, input.payload).selected,
              rows,
            );
        }
        const { selected, untouched } = this.selectRecords(rows, input.payload);
        if (untouched.length) {
          const result = await this.commitOnRecords(
            input,
            selected,
            baseRevision,
            unusualCodes(rows),
            rows,
          ).catch(
            // Whatever the reason, the answer comes from all the records, as it always has.
            (error: unknown) => {
              commandRecordsCheck.fellBack?.(input.action, error);
              return undefined;
            },
          );
          if (result) {
            const { state: worked, ...outcome } = result;
            let whole: TransactionState | undefined;
            return {
              ...outcome,
              // Built only when asked for: most callers need just the changes.
              get state() {
                return (whole ??= joinUntouched(input.actor.tenantId, worked, untouched, rows));
              },
            };
          }
        }
      }
      return await this.commitOnRecords(input, rows, baseRevision);
    } catch (error) {
      const duplicate = await this.readMutationCommit(input.actor.tenantId, input.idempotencyKey);
      if (duplicate) {
        if (duplicate.requestHash !== input.requestHash || duplicate.actorId !== input.actor.id) {
          throw new ServerOperationError(
            "DUPLICATE",
            409,
            "Idempotency key was already used for a different request",
          );
        }
        return { ...(await this.replayState(input.actor.tenantId, duplicate)), duplicate: true };
      }
      if (error instanceof HybridWriterFenced) throw error.asOperationError();
      if (
        input.guards?.length &&
        error instanceof Error &&
        /base_revision/i.test(error.message) &&
        /null/i.test(error.message)
      )
        throw new ServerOperationError(
          "CONFLICT",
          409,
          "Guarded menu or QR capability changed; refresh and retry.",
        );
      if (isConstraintError(error)) {
        throw new ServerOperationError(
          "CONFLICT",
          409,
          "Authoritative state changed concurrently; reload and retry the command",
        );
      }
      throw error;
    }
  }

  /**
   * Commits an everyday command having read only the records it concerns. Undefined when that is
   * not possible for this command; the caller then reads all of them.
   */
  private async commitOnCommandRead(
    input: TransactionMutationCommit,
  ): Promise<TransactionMutationResult | undefined> {
    if (!worksOnSelection(input)) return undefined;
    const { tenantId } = input.actor;
    const { revision, notes } = await this.readCommandNotes(tenantId);
    if (input.expectedRevision !== undefined && input.expectedRevision !== revision)
      throw new SelectiveRevisionConflict();
    const rows = await this.readForCommand(tenantId, input.payload, revision, notes);
    if (!rows) return undefined;
    const { selected } = this.selectRecords(rows, input.payload);
    let all: AuthoritativeRow[] | undefined;
    if (commandRecordsCheck.verifyRead) {
      all = await this.loadRows(tenantId);
      await this.compareReads(input, revision, selected, all);
    }
    // Rows read while another commit landed are caught by the base revision this one requires.
    try {
      return {
        ...(await this.commitOnRecords(input, selected, revision, notes!.unusualCodes, all)),
        partial: true,
      };
    } catch (error) {
      // The batch rolls back on serialization failure. If the revision actually moved,
      // a constraint failure can also be the normal concurrent-writer guard. A failed
      // constraint with an unchanged revision may mean the selection missed a record.
      if (
        error instanceof DatabaseSerializationError ||
        (error instanceof ServerOperationError &&
          error.code === "CONFLICT" &&
          error.message ===
            "Authoritative state changed concurrently; reload and retry the command") ||
        (isConstraintError(error) && (await this.revision(tenantId)) !== revision)
      )
        throw new SelectiveRevisionConflict();
      throw error;
    }
  }

  /** Tests only: the partial read must hold every record that would be picked from all of them. */
  private async compareReads(
    input: TransactionMutationCommit,
    revision: number,
    selected: AuthoritativeRow[],
    all: AuthoritativeRow[],
  ) {
    const names = (rows: AuthoritativeRow[]) =>
      rows.map((row) => `${row.entity_type}:${row.entity_id}`).sort();
    if ((await this.revision(input.actor.tenantId)) === revision)
      commandRecordsCheck.verifyRead?.({
        action: input.action,
        read: names(selected),
        expected: names(selectCommandRecords(all, input.payload).selected),
      });
  }

  /**
   * The rows an everyday command could need, without the closed history. Undefined when a few
   * rounds do not show that nothing is missing.
   */
  private async readForCommand(
    tenantId: string,
    payload: unknown,
    revision: number,
    notes: CommandNotes | undefined,
  ) {
    const last = this.lastCommandRead;
    if (last?.tenantId === tenantId && last.payload === payload && last.revision === revision)
      return last.rows;
    // A branch hub numbers its records with its own prefix.
    if (!notes || transactionRecordIdNamespace()) return undefined;

    const ids = new Set(commandTargetIds(payload));
    // Payloads also name tenants, branches, menu products and payment methods. Those
    // identifiers may appear in every historical sale, but the selector only follows
    // actual nameable records, not every identifier the caller sends.
    const links = new Set<string>();
    const codes = new Set(referencesIn(payload));
    const closeDates = new Set<string>();
    const now = Date.now();
    let since: number | undefined;
    const lower = (rows: AuthoritativeRow[]) => {
      let lowered = false;
      for (const row of rows) {
        // Printed tickets name their order; nothing is looked up by naming a ticket.
        if (row.entity_type === "state:kitchenPrintObligations") continue;
        const created = Date.parse(row.created_at) - LINK_SLACK_MS;
        if (!Number.isFinite(created)) return undefined;
        if (since === undefined || created < since) {
          since = created;
          lowered = true;
        }
      }
      return lowered;
    };
    if (ids.size > MAX_COMMAND_IDS) return undefined;
    if (ids.size) {
      const named = await this.loadNamedRows(tenantId, [...ids]);
      if (lower(named) === undefined) return undefined;
      for (const row of named) if (LINKED.has(row.entity_type)) links.add(row.entity_id);
    }
    for (let round = 0; round < MAX_COMMAND_READS; round += 1) {
      if (
        ids.size > MAX_COMMAND_IDS ||
        links.size > MAX_COMMAND_IDS ||
        codes.size > MAX_COMMAND_IDS
      )
        return undefined;
      // A code without letters or digits cannot be searched for this way.
      if ([...codes].some((code) => !/^[A-Z0-9]+$/.test(code))) return undefined;
      if (codes.size && Object.values(notes.unusualCodes).flat().length > MAX_COMMAND_IDS)
        return undefined;
      const { sql, binds } = commandRecordQuery(
        {
          tenantId,
          ids: [...ids],
          links: [...links],
          codes: [...codes],
          since: since === undefined ? undefined : new Date(since).toISOString(),
          closesFrom: new Date(Math.min(since ?? now, now) - 4 * DAY_MS).toISOString().slice(0, 10),
          closeDates: [...closeDates],
          ...notes,
        },
        ROW_COLUMNS,
      );
      const result = await this.db
        .prepare(sql)
        .bind(...binds)
        .all<AuthoritativeRow>();
      const rows = result.results ?? [];
      const { followed, selected } = this.selectRecords(rows, payload);

      // Everything that was followed must have been asked for, and from early enough.
      const lowered = lower(followed.rows);
      if (lowered === undefined) return undefined;
      let more = lowered;
      const known = new Set(rows.map((row) => row.entity_id));
      for (const id of followed.ids)
        if (!ids.has(id)) {
          ids.add(id);
          more ||= !known.has(id);
        }
      // Knowing an entity is not proof that its incoming links were fetched. Expand the
      // reverse-link frontier explicitly, including dependencies used in ledger projection.
      for (const row of followed.rows)
        if (LINKED.has(row.entity_type) && !links.has(row.entity_id)) {
          links.add(row.entity_id);
          more = true;
        }
      if (since !== undefined)
        for (const row of selected)
          if (
            (row.entity_type === "state:payments" || row.entity_type === "payments:transactions") &&
            !notes.lastNumbers[row.entity_type]?.includes(row.entity_id) &&
            !links.has(row.entity_id)
          ) {
            links.add(row.entity_id);
            more = true;
          }
      for (const code of followed.references)
        if (!codes.has(code)) {
          codes.add(code);
          more = true;
        }
      const oldestClose = new Date(Math.min(since ?? now, now) - 4 * DAY_MS)
        .toISOString()
        .slice(0, 10);
      for (const { business_date: date } of followed.rows)
        if (date && date < oldestClose && !closeDates.has(date)) {
          closeDates.add(date);
          more = true;
        }
      if (more) continue;
      this.lastCommandRead = { tenantId, payload, revision, rows };
      return rows;
    }
    return undefined;
  }

  private async loadNamedRows(tenantId: string, ids: string[]) {
    const result = await this.db
      .prepare(
        `SELECT ${ROW_COLUMNS} FROM authoritative_records
         WHERE tenant_id = ? AND entity_type IN (${sqlList([...NAMEABLE])})
           AND entity_id IN (${ids.map(() => "?").join(", ")})`,
      )
      .bind(tenantId, ...ids)
      .all<AuthoritativeRow>();
    return result.results ?? [];
  }

  /** Runs the command's rules on the given records and commits what they change. */
  private async commitOnRecords(
    input: TransactionMutationCommit,
    currentRows: AuthoritativeRow[],
    baseRevision: number,
    // Both given when `currentRows` is a selection: the codes for the next command's notes, and
    // (when at hand) all rows, for the tests' check.
    unusual?: Record<string, string[]>,
    allRows?: AuthoritativeRow[],
  ): Promise<TransactionMutationResult> {
    if (allRows && commandRecordsCheck.verify)
      await this.compareWithAllRecords(input, currentRows, allRows);
    const current = reconstructState(input.actor.tenantId, currentRows);
    const authoritative = await this.authoritativeMutationInput(current, input);
    // Hybrid replay (Phase 4): the same rules under the till's clock, identifier stream and
    // record namespace, so a command committed offline produces the same records here.
    const apply = () => applyServerMutation(current, input.action, authoritative, input.actor);
    const next = businessRuleErrors(() =>
      input.replayContext ? withReplayContext(input.replayContext, apply) : apply(),
    );
    input.validateTransition?.(current, next);
    if (input.verifyTransition) await input.verifyTransition(current, next);
    const orderId = mutationOrderId(current, next, input.action, input.payload);
    const followup = input.prepareFollowup?.(current, next);
    const followupJobIds: string[] = [];
    let changed: RecordKeys | undefined;
    const revision = await this.persistState({
      onChanged: (keys) => (changed = keys),
      ...(unusual ? { unusualCodes: unusual } : {}),
      state: next,
      actor: input.actor,
      action: input.action,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      correlationId: input.correlationId,
      reason: `Mutation ${input.action}`,
      requiredBaseRevision: baseRevision,
      currentRows,
      guards: input.guards,
      orderId,
      followup,
      followupJobIds,
      ...(input.deviceId ? { deviceId: input.deviceId } : {}),
      additionalStatements: async (db, commit) => [
        ...(await saleCountStatements(db, {
          before: current,
          after: next,
          actor: input.actor,
          idempotencyKey: input.idempotencyKey,
          stamp: commit.stamp,
          enforce: input.refuseSoldOut === true,
        })),
        ...((await input.additionalStatements?.(db, commit)) ?? []),
      ],
      writer: input.hybridWriter
        ? { kind: "hybrid-holder", ...input.hybridWriter }
        : { kind: "interactive" },
    });
    const changes = changed && {
      keys: changed,
      state: pickRecords(input.actor.tenantId, next, changed),
    };
    if (changes && commandRecordsCheck.verifyChanges) {
      const whole = await this.loadState(input.actor.tenantId);
      if ((await this.revision(input.actor.tenantId)) === revision)
        await commandRecordsCheck.verifyChanges({
          action: input.action,
          before: reconstructState(input.actor.tenantId, allRows ?? currentRows),
          after: whole,
          changes,
          since: baseRevision,
        });
      // Long after today, so that only what is still open counts as recent.
      const later = new Date(Date.now() + 400 * 24 * 60 * 60 * 1_000);
      const open = await this.loadOpenRecords(input.actor.tenantId, later);
      // This read is only for comparing; the last one the caller relies on was whole.
      this.partialReads.delete(input.actor.tenantId);
      if ((await this.revision(input.actor.tenantId)) === revision)
        await commandRecordsCheck.verifyOpenRecords?.({ action: input.action, open, whole });
    }
    return {
      state: next,
      revision,
      duplicate: false,
      orderId,
      followupJobIds,
      ...(changes ? { changes } : {}),
    };
  }

  private selectRecords(rows: AuthoritativeRow[], payload: unknown) {
    const last = this.lastSelection;
    if (last && last.rows === rows && last.payload === payload) return last.result;
    const result = selectCommandRecords(rows, payload);
    this.lastSelection = { rows, payload, result };
    return result;
  }

  async loadStateForCommand(tenantId: string, action: string, payload: unknown) {
    if (!isSelectiveCommand(action)) return this.loadState(tenantId);
    const { revision, notes } = await this.readCommandNotes(tenantId);
    const read = await this.readForCommand(tenantId, payload, revision, notes);
    const rows = read ?? (await this.currentSnapshot(tenantId)).rows;
    this.partialReads.add(tenantId);
    return reconstructState(tenantId, this.selectRecords(rows, payload).selected);
  }

  async changesSince(tenantId: string, since: number) {
    const revision = await this.revision(tenantId);
    if (since === revision) return { revision, keys: {}, state: reconstructState(tenantId, []) };
    if (since > revision || revision - since > MAX_REVISIONS_BEHIND) return undefined;
    const commits = await this.db
      .prepare(
        `SELECT CASE WHEN length(response_json) <= ${MAX_RECEIPT_LENGTH} THEN response_json ELSE NULL END AS receipt
         FROM mutation_commits WHERE tenant_id = ? AND base_revision >= ? AND base_revision < ?`,
      )
      .bind(tenantId, since, revision)
      .all<{ receipt: string | null }>();
    const receipts = commits.results ?? [];
    // Every revision in between must say what it changed.
    if (receipts.length !== revision - since) return undefined;
    const merged = new Map<string, Set<string>>();
    let total = 0;
    for (const { receipt } of receipts) {
      const changed = parseObject(receipt ?? "{}")["changed"];
      if (!isRecord(changed)) return undefined;
      for (const [entityType, ids] of Object.entries(changed as RecordKeys)) {
        const known = merged.get(entityType) ?? new Set<string>();
        ids.forEach((id) => known.add(id));
        merged.set(entityType, known);
      }
    }
    for (const ids of merged.values()) total += ids.size;
    if (total > MAX_CHANGED_RECORDS) return undefined;
    const keys = Object.fromEntries([...merged].map(([type, ids]) => [type, [...ids]]));
    const rows = await this.loadRowsByKey(
      tenantId,
      Object.entries(keys).flatMap(([entityType, ids]) =>
        ids.map((entityId) => ({ entityType, entityId })),
      ),
    );
    // A commit in between could have changed some of these rows and not the others.
    if ((await this.revision(tenantId)) !== revision) return undefined;
    this.partialReads.add(tenantId);
    return { revision, keys, state: reconstructState(tenantId, rows) };
  }

  /** Tests only: what the rules change on the selected records, and on every record. */
  private async compareWithAllRecords(
    input: TransactionMutationCommit,
    selected: AuthoritativeRow[],
    all: AuthoritativeRow[],
  ) {
    const context = {
      clock: new Date().toISOString(),
      uuidSeed: `check:${input.idempotencyKey}`.slice(0, 200),
      ...(transactionRecordIdNamespace()
        ? { recordNamespace: transactionRecordIdNamespace()! }
        : {}),
    };
    const run = async (rows: AuthoritativeRow[]) => {
      const before = reconstructState(input.actor.tenantId, rows);
      try {
        const payload = await this.authoritativeMutationInput(before, {
          ...input,
          payload: structuredClone(input.payload),
        });
        return withReplayContext(context, () =>
          applyServerMutation(before, input.action, payload, input.actor),
        );
      } catch (error) {
        return `refused: ${(error as Error).message}`;
      }
    };
    const changes = (rows: AuthoritativeRow[], after: TransactionState | string) => {
      if (typeof after === "string") return [after];
      const stored = new Map(
        rows.map((row) => [`${row.entity_type}:${row.entity_id}`, row.payload_json]),
      );
      const kept = new Set<string>();
      const changed = flattenState(after).flatMap((entity) => {
        const key = `${entity.entityType}:${entity.entityId}`;
        kept.add(key);
        return stored.get(key) === entity.payloadJson ? [] : [`${key} ${entity.payloadJson}`];
      });
      const removed = [...stored.keys()].filter((key) => !kept.has(key));
      return [...changed, ...removed.map((key) => `removed ${key}`)].sort();
    };
    const everything = (state: TransactionState | string) =>
      typeof state === "string"
        ? [state]
        : flattenState(state).map((e) => `${e.entityType}:${e.entityId} ${e.payloadJson}`);
    // By name: a partial read holds its own copies of the rows.
    const chosen = new Set(selected.map((row) => `${row.entity_type}:${row.entity_id}`));
    const untouched = all.filter((row) => !chosen.has(`${row.entity_type}:${row.entity_id}`));
    const selective = await run(selected);
    const complete = await run(all);
    commandRecordsCheck.verify?.({
      action: input.action,
      selective: changes(selected, selective),
      complete: changes(all, complete),
      returned: everything(
        typeof selective === "string"
          ? selective
          : joinUntouched(input.actor.tenantId, selective, untouched, all),
      ),
      expected: everything(complete),
    });
  }

  async revision(tenantId: string) {
    await this.assertTenant(tenantId);
    const row = await this.db
      .prepare("SELECT revision FROM tenant_state_read_models WHERE tenant_id = ?")
      .bind(tenantId)
      .first<RevisionRow>();
    return row?.revision ?? 0;
  }

  /** The revision, and what the commit that made it noted for the next command, if it did. */
  private async readCommandNotes(tenantId: string) {
    await this.assertTenant(tenantId);
    const row = await this.db
      .prepare("SELECT revision, payload_json FROM tenant_state_read_models WHERE tenant_id = ?")
      .bind(tenantId)
      .first<{ revision: number; payload_json: string }>();
    const revision = Number(row?.revision ?? 0);
    const stored = parseObject(row?.payload_json ?? "{}");
    // Written with their revision: another writer moves only the revision, and then they are old.
    const notes =
      stored["revision"] === revision &&
      isRecord(stored["lastNumbers"]) &&
      isRecord(stored["unusualCodes"])
        ? (stored as unknown as CommandNotes)
        : undefined;
    return {
      revision,
      notes: notes && { lastNumbers: notes.lastNumbers, unusualCodes: notes.unusualCodes },
    };
  }

  /** The revision and whether hybrid event capture is on, in the one read a commit makes. */
  private async readEventStream(tenantId: string) {
    await this.assertTenant(tenantId);
    const row = await this.db
      .prepare("SELECT revision, event_capture FROM tenant_state_read_models WHERE tenant_id = ?")
      .bind(tenantId)
      .first<{ revision: number; event_capture: number }>();
    return { revision: Number(row?.revision ?? 0), eventCapture: Number(row?.event_capture) === 1 };
  }

  async getIdempotency(tenantId: string, key: string) {
    await this.assertTenant(tenantId);
    const row = await this.db
      .prepare(
        "SELECT payload_json FROM authoritative_records WHERE tenant_id = ? AND entity_type = ? AND entity_id = ?",
      )
      .bind(tenantId, IDEMPOTENCY_ENTITY, key)
      .first<{ payload_json: string }>();
    return row ? (JSON.parse(row.payload_json) as IdempotencyRecord) : null;
  }

  async saveIdempotency(record: IdempotencyRecord) {
    await this.assertTenant(record.tenantId);
    const stamp = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT INTO authoritative_records
          (tenant_id, entity_type, entity_id, payload_json, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(tenant_id, entity_type, entity_id) DO NOTHING`,
      )
      .bind(record.tenantId, IDEMPOTENCY_ENTITY, record.key, JSON.stringify(record), stamp, stamp)
      .run();
  }

  async appendProviderEvent(event: ProviderWebhookEvent) {
    await this.assertTenant(event.tenantId);
    await this.db
      .prepare(
        `INSERT INTO authoritative_records
          (tenant_id, entity_type, entity_id, status, payload_json, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(tenant_id, entity_type, entity_id) DO NOTHING`,
      )
      .bind(
        event.tenantId,
        PROVIDER_EVENT_ENTITY,
        event.id,
        event.processed ? "PROCESSED" : "RECEIVED",
        JSON.stringify(event),
        event.receivedAt,
        event.receivedAt,
      )
      .run();
  }

  private async persistState(input: {
    state: TransactionState;
    actor: ServerActor;
    action: string;
    idempotencyKey: string;
    requestHash: string;
    correlationId: string;
    requiredBaseRevision?: number;
    guards?: import("@/lib/seramet-repository").TransactionGuard[];
    // Rows already read at requiredBaseRevision; the revision check below proves they are
    // still current, and the batch's unique base revision rejects a commit that lands after it.
    currentRows?: AuthoritativeRow[];
    deviceId?: string;
    orderId?: string;
    followup?: TransactionFollowup;
    followupJobIds?: string[];
    /** Told which records the commit changes, if that was recorded with it. */
    onChanged?: (keys: RecordKeys) => void;
    /** Known already for all records; needed when `currentRows` holds only some of them. */
    unusualCodes?: Record<string, string[]>;
    additionalStatements?: TransactionMutationCommit["additionalStatements"];
    reason: string;
    /** Who is writing, for the hybrid branch-authority guard (Phase 4). */
    writer?: HybridWriter;
  }) {
    await this.assertTenant(input.actor.tenantId);
    const tenantId = input.actor.tenantId;
    if (input.currentRows && input.requiredBaseRevision === undefined) {
      throw new Error("Preloaded state rows need the revision they were read at");
    }
    const [currentRows, stream] = await Promise.all([
      input.currentRows ?? this.loadRows(tenantId),
      this.readEventStream(tenantId),
    ]);
    const observedRevision = stream.revision;
    const baseRevision = input.requiredBaseRevision ?? observedRevision;
    if (observedRevision !== baseRevision) throw new SelectiveRevisionConflict();
    const currentDomainRows = currentRows.filter((row) => isStateEntity(row.entity_type));
    const currentByKey = new Map(
      currentDomainRows.map((row) => [`${row.entity_type}:${row.entity_id}`, row]),
    );
    const nextEntities = flattenState(input.state).map((entity) => {
      if (entity.entityType !== "payments:transactions") return entity;
      const current = currentByKey.get(`${entity.entityType}:${entity.entityId}`);
      if (!current || current.status !== "CONFIRMED") return entity;
      const original = JSON.parse(
        current.payload_json,
      ) as import("@/payments/types").PaymentTransaction;
      if (original.metadata["directPayment"] !== true) return entity;
      const projected = projectDirectCollection(
        original,
        input.state.paymentOperations?.allocations ?? [],
      );
      // Only discard a change if it is precisely the balance/metadata projected from
      // allocations. All other edits still reach the immutable database guard.
      if (JSON.stringify(projected) === entity.payloadJson)
        return { ...entity, payloadJson: current.payload_json };
      return entity;
    });
    const nextKeys = new Set(nextEntities.map((item) => `${item.entityType}:${item.entityId}`));
    const stamp = new Date().toISOString();
    const newRevision = baseRevision + 1;
    // Hybrid Phase 2: while a restaurant has event capture on, every changed record gets one
    // domain event in this same transaction (docs/hybrid/phase-2). Capture off costs nothing.
    const domainEvents = stream.eventCapture
      ? await deriveDomainEvents(recordChanges(nextEntities, currentByKey, currentDomainRows))
      : [];
    // Hybrid Phase 4: while a restaurant is in hybrid mode (capture on), a commit is refused in
    // its own transaction if it would write a branch run by a local installation, or change a
    // record that installation owns, unless the writer is that installation under its current
    // epoch (docs/hybrid/phase-4/TRANSACTION_AUTHORITY_MODEL.md). Capture off costs nothing.
    const writerGuard = stream.eventCapture
      ? hybridWriterGuard(
          tenantId,
          input.writer ?? { kind: "interactive" },
          hybridTouchedRecords(nextEntities, currentByKey, currentDomainRows),
        )
      : undefined;
    const guards = [...(input.guards ?? []), ...(writerGuard ? [writerGuard] : [])];
    // Replay answers from the current state (see replayState), so a commit stores only
    // its revision rather than another full copy of the tenant's state.
    const changed = changedKeys(nextEntities, currentByKey, currentDomainRows);
    const responseJson = JSON.stringify({
      revision: newRevision,
      ...(input.orderId ? { orderId: input.orderId, branchId: input.actor.branchId } : {}),
      ...(changed ? { changed } : {}),
    });
    const statements: D1PreparedStatement[] = [];

    statements.push(
      ...(await this.legacyInventoryBridgeStatements(
        tenantId,
        nextEntities,
        currentByKey,
        input,
        stamp,
      )),
    );
    statements.push(
      ...(await this.crmTransactionBridgeStatements(
        tenantId,
        nextEntities,
        currentByKey,
        input,
        stamp,
      )),
    );
    statements.push(
      ...(await this.reservationDepositBridgeStatements(
        tenantId,
        nextEntities,
        currentByKey,
        input,
        stamp,
      )),
    );
    statements.push(
      ...(await this.operationalFinancialBridgeStatements(
        tenantId,
        nextEntities,
        currentByKey,
        input,
        stamp,
      )),
    );
    statements.push(...this.fxPaymentBridgeStatements(tenantId, nextEntities, currentByKey, stamp));

    const mutationCommit = this.db
      .prepare(
        `INSERT INTO mutation_commits
            (tenant_id, id, idempotency_key, action, actor_id, device_id, correlation_id,
             base_revision, new_revision, request_hash, response_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, CASE WHEN (${guards.map((guard) => `(${guard.predicate})`).join(" AND ") || "1=1"}) AND (${EVENT_CAPTURE_GUARD}) THEN CAST(? AS INTEGER) ELSE NULL END, ?, ?, ?, ?)`,
      )
      .bind(
        tenantId,
        crypto.randomUUID(),
        input.idempotencyKey,
        input.action,
        input.actor.id,
        input.deviceId ?? null,
        input.correlationId,
        ...guards.flatMap((guard) => guard.bindings),
        // The commit is refused (as a concurrent change) if capture was switched on or off
        // after it was read, so no commit can skip events once capture is on.
        tenantId,
        stream.eventCapture ? 1 : 0,
        baseRevision,
        newRevision,
        input.requestHash,
        responseJson,
        stamp,
      );
    // For ordinary unguarded cloud writes, claim the unique tenant/base revision
    // before any bridge tries to persist a newly numbered invoice/payment. Competing
    // writers then lose at the commit gate instead of reaching unrelated immutable
    // payment rows first. A later error still rolls the entire batch (including the
    // claim) back. Guarded and hybrid writes retain their existing statement order.
    if (!guards.length && !stream.eventCapture) statements.unshift(mutationCommit);
    else statements.push(mutationCommit);
    const realtimeEvent: RealtimeEvent = {
      id: crypto.randomUUID(),
      branchId: input.actor.branchId ?? null,
      topic: "transactions",
      entityType: "TRANSACTION_COMMAND",
      entityId: input.idempotencyKey,
      eventType: input.action,
      correlationId: input.correlationId,
      payload: { revision: newRevision },
      createdAt: stamp,
    };
    statements.push(
      this.db
        .prepare(
          `INSERT INTO realtime_events
            (tenant_id,id,branch_id,topic,entity_type,entity_id,event_type,correlation_id,
             payload_json,created_at,expires_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          tenantId,
          realtimeEvent.id,
          realtimeEvent.branchId,
          realtimeEvent.topic,
          realtimeEvent.entityType,
          realtimeEvent.entityId,
          realtimeEvent.eventType,
          realtimeEvent.correlationId,
          JSON.stringify(realtimeEvent.payload),
          stamp,
          new Date(Date.parse(stamp) + 24 * 60 * 60 * 1_000).toISOString(),
        ),
    );

    for (const entity of nextEntities) {
      const key = `${entity.entityType}:${entity.entityId}`;
      const current = currentByKey.get(key);
      if (current?.payload_json === entity.payloadJson) continue;
      // A record that was not among the rows read is new, so it is inserted strictly: if a
      // row with its key exists after all, the whole batch fails as a conflict. The guarded
      // upsert would skip that row silently and let the commit report success without it.
      statements.push(
        current
          ? upsertEntity(this.db, tenantId, entity, current.version)
          : insertEntity(this.db, tenantId, entity),
      );
    }
    for (const row of currentDomainRows) {
      if (nextKeys.has(`${row.entity_type}:${row.entity_id}`)) continue;
      statements.push(
        this.db
          .prepare(
            "DELETE FROM authoritative_records WHERE tenant_id = ? AND entity_type = ? AND entity_id = ? AND version = ?",
          )
          .bind(tenantId, row.entity_type, row.entity_id, row.version),
      );
    }

    statements.push(
      this.db
        .prepare(
          `INSERT INTO tenant_state_read_models
            (tenant_id, schema_version, revision, payload_json, updated_by, updated_at)
           VALUES (?, 3, ?, ?, ?, ?)
           ON CONFLICT(tenant_id) DO UPDATE SET
             schema_version = excluded.schema_version,
             revision = excluded.revision,
             payload_json = excluded.payload_json,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at${
               domainEvents.length
                 ? `,
             event_sequence = tenant_state_read_models.event_sequence + CAST(? AS INTEGER)`
                 : ""
             }
           WHERE tenant_state_read_models.revision = ?`,
        )
        .bind(
          tenantId,
          newRevision,
          // The read model is kept for its revision (conflict detection and the snapshot cache).
          // Its payload holds only what the next command needs to know about records it will
          // not read: the last numbers used, and codes the database cannot compare.
          JSON.stringify({
            revision: newRevision,
            lastNumbers: lastNumbers(
              nextEntities.map(({ entityType, entityId }) => ({
                entity_type: entityType,
                entity_id: entityId,
              })),
            ),
            unusualCodes: unusualCodes(
              nextEntities
                .filter(
                  (entity) =>
                    currentByKey.get(`${entity.entityType}:${entity.entityId}`)?.payload_json !==
                    entity.payloadJson,
                )
                .map(({ entityType, entityId, payloadJson }) => ({
                  entity_type: entityType,
                  entity_id: entityId,
                  payload_json: payloadJson,
                })),
              input.unusualCodes ?? unusualCodes(currentDomainRows),
            ),
          }),
          input.actor.id,
          stamp,
          ...(domainEvents.length ? [domainEvents.length] : []),
          baseRevision,
        ),
    );
    if (domainEvents.length) {
      // One statement for the whole commit. Positions follow the event_sequence just advanced
      // above, in derivation order; nothing is inserted unless this commit's revision landed.
      statements.push(
        this.db
          .prepare(
            `INSERT INTO domain_events
              (tenant_id, sequence, id, branch_id, event_type, schema_version, aggregate_type,
               aggregate_id, aggregate_version, commit_revision, command, correlation_id,
               causation_id, actor_id, device_id, occurred_at, payload_json, payload_hash)
             SELECT rm.tenant_id,
               rm.event_sequence - CAST(? AS INTEGER) + 1 + CAST(e.key AS INTEGER),
               json_extract(e.value, '$.id'), json_extract(e.value, '$.branchId'),
               json_extract(e.value, '$.type'),
               CAST(json_extract(e.value, '$.schemaVersion') AS INTEGER),
               json_extract(e.value, '$.aggregateType'), json_extract(e.value, '$.aggregateId'),
               CAST(json_extract(e.value, '$.aggregateVersion') AS INTEGER),
               rm.revision, ?, ?, ?, ?, ?, ?,
               json_extract(e.value, '$.payloadJson'), json_extract(e.value, '$.payloadHash')
             FROM tenant_state_read_models rm, json_each(CAST(? AS TEXT)) e
             WHERE rm.tenant_id = ? AND rm.event_capture = 1
               AND rm.revision = CAST(? AS INTEGER)`,
          )
          .bind(
            domainEvents.length,
            input.action,
            input.correlationId,
            input.idempotencyKey,
            input.actor.id,
            input.deviceId ?? null,
            stamp,
            JSON.stringify(domainEvents),
            tenantId,
            newRevision,
          ),
      );
    }
    if (input.additionalStatements)
      statements.push(
        ...(await input.additionalStatements(this.db, {
          baseRevision,
          newRevision,
          stamp,
          state: input.state,
        })),
      );
    statements.push(
      this.db
        .prepare(
          `INSERT INTO audit_events
            (tenant_id, id, branch_id, actor_id, device_id, action, entity_type, entity_id,
             before_hash, after_hash, reason, correlation_id, session_id, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'TRANSACTION_STATE', ?, ?, ?, ?, ?, ?, '{}', ?)`,
        )
        .bind(
          tenantId,
          crypto.randomUUID(),
          input.actor.branchId ?? null,
          input.actor.id,
          input.deviceId ?? null,
          input.action,
          input.idempotencyKey,
          // Of the records the command worked on: all of them, or its selection.
          await sha256(JSON.stringify(currentDomainRows.map((row) => row.payload_json))),
          await sha256(JSON.stringify(input.state)),
          input.reason,
          input.correlationId,
          input.actor.sessionId ?? null,
          stamp,
        ),
    );

    // Persist downstream work in the same transaction as the sale. The queue is only a
    // wake-up hint; the scheduled recovery sweep can deliver any committed pending job.
    if (input.followup) {
      const { domain, managementBranchIds } = input.followup;
      if (domain.orderEvents.length || domain.availability.length) {
        const jobId = crypto.randomUUID();
        statements.push(
          this.db
            .prepare(
              `INSERT INTO worker_jobs
            (tenant_id,id,branch_id,job_type,payload_json,idempotency_key,correlation_id,
             status,attempt_count,max_attempts,scheduled_at,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,'PENDING',0,8,?,?,?)`,
            )
            .bind(
              tenantId,
              jobId,
              input.actor.branchId ?? null,
              transactionFollowupJob,
              JSON.stringify(domain),
              `transaction-domain:${input.idempotencyKey}`,
              input.correlationId,
              stamp,
              stamp,
              stamp,
            ),
        );
        input.followupJobIds?.push(jobId);
      }
      for (const branchId of new Set(managementBranchIds)) {
        const jobId = crypto.randomUUID();
        const key = `transaction-management:${input.idempotencyKey}:${branchId}`;
        const payload = JSON.stringify({ branchId, businessDate: null });
        statements.push(
          this.db
            .prepare(
              `INSERT INTO worker_jobs
              (tenant_id,id,branch_id,job_type,payload_json,idempotency_key,correlation_id,
               status,attempt_count,max_attempts,scheduled_at,created_at,updated_at)
             VALUES (?,?,?,'MANAGEMENT_INTELLIGENCE_RECALCULATION',?,?,?,'PENDING',0,8,?,?,?)`,
            )
            .bind(
              tenantId,
              jobId,
              branchId,
              payload,
              key,
              input.correlationId,
              stamp,
              stamp,
              stamp,
            ),
          this.db
            .prepare(
              `INSERT INTO management_recalculation_events
              (tenant_id,id,branch_id,event_type,entity_type,entity_id,idempotency_key,status,
               correlation_id,payload_json,created_at)
             VALUES (?,?,?,'RECALCULATION_REQUESTED','WORKER_JOB',?,?,'PENDING',?,?,?)`,
            )
            .bind(
              tenantId,
              crypto.randomUUID(),
              branchId,
              jobId,
              key,
              input.correlationId,
              payload,
              stamp,
            ),
        );
        input.followupJobIds?.push(jobId);
      }
    }

    // Whether the batch commits or fails, the rows read before it are no longer known current.
    this.snapshots.delete(tenantId);
    try {
      await this.db.batch(statements);
    } catch (error) {
      // The guard is part of the commit's own statement; only when the commit was refused do we
      // read it once more, to report a fenced writer instead of a generic concurrent change.
      if (
        writerGuard &&
        /base_revision/i.test(String((error as Error)?.message)) &&
        !(await this.guardHolds(writerGuard))
      )
        throw new HybridWriterFenced(input.writer?.kind ?? "interactive");
      throw error;
    }
    // Committed: push the event to the restaurant's open devices (the row is the catch-up log).
    await notifyRealtimeHub(this.options.realtimeHub, tenantId, [realtimeEvent]);
    if (changed) input.onChanged?.(changed);
    return newRevision;
  }

  private async guardHolds(guard: TransactionGuard) {
    const row = await this.db
      .prepare(`SELECT CASE WHEN (${guard.predicate}) THEN 1 ELSE 0 END AS holds`)
      .bind(...guard.bindings)
      .first<{ holds: number }>();
    return Number(row?.holds) === 1;
  }

  /** The tenant's state rows at the current revision, read from the database at most once. */
  private async currentSnapshot(tenantId: string): Promise<StateSnapshot> {
    const revision = await this.revision(tenantId);
    const cached = this.snapshots.get(tenantId);
    if (cached?.revision === revision) return cached;
    // The revision is read before the rows: a commit landing in between makes the next
    // revision read differ from it, so these rows are never reused as an older revision's.
    const snapshot = { revision, rows: await this.loadRows(tenantId) };
    this.snapshots.set(tenantId, snapshot);
    return snapshot;
  }

  private async loadStateAtStableRevision(tenantId: string) {
    const { rows, revision } = await this.loadRowsAtStableRevision(tenantId);
    return { state: reconstructState(tenantId, rows), rows, revision };
  }

  private async loadRowsAtStableRevision(tenantId: string) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await this.currentSnapshot(tenantId);
      const after = await this.revision(tenantId);
      if (snapshot.revision === after) return { rows: snapshot.rows, revision: after };
    }
    throw new ServerOperationError(
      "CONFLICT",
      409,
      "Authoritative state changed while the command was being prepared",
    );
  }

  private async operationalFinancialBridgeStatements(
    tenantId: string,
    nextEntities: PersistedEntity[],
    currentByKey: Map<string, AuthoritativeRow>,
    input: { actor: ServerActor; correlationId: string },
    stamp: string,
  ) {
    const tenant = await this.db
      .prepare("SELECT default_currency FROM tenants WHERE id=? AND active=1")
      .bind(tenantId)
      .first<{ default_currency: string }>();
    if (!tenant?.default_currency) {
      throw new ServerOperationError("VALIDATION_FAILED", 400, "Tenant currency is not configured");
    }
    const branches = await this.db
      .prepare(
        `SELECT id,code,name,timezone,business_day_cutoff_minutes FROM branches
         WHERE tenant_id=? AND active=1`,
      )
      .bind(tenantId)
      .all<{
        id: string;
        code: string;
        name: string;
        timezone: string;
        business_day_cutoff_minutes: number;
      }>();
    type FinancialBranch = {
      id: string;
      code: string;
      name: string;
      timezone: string;
      business_day_cutoff_minutes: number;
    };
    const branchByReference = new Map<string, FinancialBranch>();
    for (const branch of branches.results ?? []) {
      branchByReference.set(branch.id, branch);
      branchByReference.set(branch.code, branch);
      branchByReference.set(branch.name, branch);
    }
    const statements: D1PreparedStatement[] = [];
    const changed = nextEntities.filter((entity) => {
      const current = currentByKey.get(`${entity.entityType}:${entity.entityId}`);
      return current?.payload_json !== entity.payloadJson;
    });
    const invoiceLedger = this.options.requireInvoiceLedger
      ? new PosInvoiceLedger(this.db)
      : undefined;
    const businessDate = (
      entity: PersistedEntity,
      payload: Record<string, unknown>,
      at: string,
    ) => {
      const branch = branchByReference.get(
        entity.branchId ?? stringValue(payload["branchId"]) ?? stringValue(payload["branch"]) ?? "",
      );
      if (!branch) {
        throw new ServerOperationError(
          "TENANT_SCOPE_VIOLATION",
          403,
          "Financial record branch is unavailable",
        );
      }
      return {
        branch,
        date:
          entity.businessDate ??
          stringValue(payload["businessDate"]) ??
          authoritativeBusinessDate({
            occurredAt: at,
            timezone: branch.timezone,
            cutoffMinutes: branch.business_day_cutoff_minutes,
          }),
      };
    };

    const changedOrders = changed.filter((item) => item.entityType === "state:orders");
    const stationsByBranch = new Map<string, StationReference[]>();
    if (changedOrders.length > 0) {
      const stations = await this.db
        .prepare("SELECT id,branch_id,code,name FROM stations WHERE tenant_id=? AND active=1")
        .bind(tenantId)
        .all<StationReference & { branch_id: string }>();
      for (const station of stations.results ?? [])
        stationsByBranch.set(station.branch_id, [
          ...(stationsByBranch.get(station.branch_id) ?? []),
          station,
        ]);
    }
    for (const entity of changedOrders) {
      const payload = parseObject(entity.payloadJson);
      const at = stringValue(payload["createdAt"]) ?? entity.createdAt;
      const scope = businessDate(entity, payload, at);
      const total = numberValue(payload["total"]);
      if (total === null || total < 0) throw new Error("Authoritative order total is invalid");
      statements.push(
        this.db
          .prepare(
            `INSERT INTO orders
              (tenant_id,id,branch_id,display_number,status,channel_id,business_date,currency,
               total_minor,correlation_id,version,payload_json,created_at,updated_at)
             VALUES (?,?,?,?,?,NULL,?,?,?,?,1,?,?,?)
             ON CONFLICT(tenant_id,id) DO UPDATE SET
               branch_id=excluded.branch_id,status=excluded.status,business_date=excluded.business_date,
               currency=excluded.currency,total_minor=excluded.total_minor,
               correlation_id=excluded.correlation_id,version=orders.version+1,
               payload_json=excluded.payload_json,updated_at=excluded.updated_at`,
          )
          .bind(
            tenantId,
            entity.entityId,
            scope.branch.id,
            entity.entityId,
            stringValue(payload["status"]) ?? "OPEN",
            scope.date,
            tenant.default_currency,
            parseMajorAmount(total, tenant.default_currency),
            input.correlationId,
            entity.payloadJson,
            at,
            entity.updatedAt,
          ),
      );
      // Each station's part of the order, for Kitchen Analytics and Management station figures.
      statements.push(
        this.db
          .prepare("DELETE FROM order_station_status WHERE tenant_id=? AND order_id=?")
          .bind(tenantId, entity.entityId),
      );
      const lines = Array.isArray(payload["lines"]) ? (payload["lines"] as TransactionLine[]) : [];
      for (const row of orderStationRows(lines, stationsByBranch.get(scope.branch.id) ?? []))
        statements.push(
          this.db
            .prepare(
              `INSERT INTO order_station_status
                (tenant_id,order_id,station_id,status,version,updated_at,payload_json)
               VALUES (?,?,?,?,1,?,?)`,
            )
            .bind(
              tenantId,
              entity.entityId,
              row.stationId,
              row.status,
              entity.updatedAt,
              JSON.stringify(row.payload),
            ),
        );
    }
    for (const entity of changed.filter((item) => item.entityType === "state:bills")) {
      const payload = parseObject(entity.payloadJson);
      const at = stringValue(payload["issuedAt"]) ?? entity.createdAt;
      const scope = businessDate(entity, payload, at);
      const total = numberValue(payload["total"]);
      const paid = numberValue(payload["paid"]);
      if (total === null || paid === null || total < 0 || paid < 0) {
        throw new Error("Authoritative invoice amount is invalid");
      }
      const totalMinor = parseMajorAmount(total, tenant.default_currency);
      const paidMinor = parseMajorAmount(paid, tenant.default_currency);
      const subtotalMinor = parseMajorAmount(
        numberValue(payload["subtotal"]) ?? total,
        tenant.default_currency,
      );
      const taxMinor = parseMajorAmount(numberValue(payload["tax"]) ?? 0, tenant.default_currency);
      const posting = invoiceLedger
        ? await invoiceLedger.prepare({
            tenantId,
            invoiceId: entity.entityId,
            branchId: scope.branch.id,
            businessDate: scope.date,
            currency: tenant.default_currency,
            payload,
            correlationId: input.correlationId,
            actorId: input.actor.id,
            stamp,
          })
        : undefined;
      const normalizedPayload = JSON.stringify({
        ...payload,
        totalMinor,
        paidMinor,
        subtotalMinor,
        taxMinor,
        ...(posting ? { invoiceLedger: posting.snapshot } : {}),
      });
      statements.push(
        this.db
          .prepare(
            `INSERT INTO invoices
              (tenant_id,id,branch_id,invoice_number,status,business_date,currency,total_minor,
               paid_minor,version,payload_json,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?)
             ON CONFLICT(tenant_id,id) DO UPDATE SET
               branch_id=excluded.branch_id,status=excluded.status,business_date=excluded.business_date,
               currency=excluded.currency,total_minor=excluded.total_minor,paid_minor=excluded.paid_minor,
               version=invoices.version+1,payload_json=excluded.payload_json,updated_at=excluded.updated_at`,
          )
          .bind(
            tenantId,
            entity.entityId,
            scope.branch.id,
            entity.entityId,
            stringValue(payload["status"]) ?? "OPEN",
            scope.date,
            tenant.default_currency,
            totalMinor,
            paidMinor,
            normalizedPayload,
            at,
            entity.updatedAt,
          ),
      );
      // The invoice's lines, replaced whenever the bill changes (splits and merges move lines).
      // Menu profitability, theoretical stock usage and complaint links read them.
      statements.push(
        this.db
          .prepare("DELETE FROM invoice_lines WHERE tenant_id=? AND invoice_id=?")
          .bind(tenantId, entity.entityId),
        ...invoiceLineRows(entity.entityId, payload, tenant.default_currency).map((line) =>
          this.db
            .prepare(
              `INSERT INTO invoice_lines
                (tenant_id,id,invoice_id,order_id,description,quantity_minor,unit_price_minor,
                 tax_minor,amount_minor,payload_json)
               VALUES (?,?,?,?,?,?,?,?,?,?)`,
            )
            .bind(
              tenantId,
              line.id,
              entity.entityId,
              line.orderId,
              line.description,
              line.quantityMinor,
              line.unitPriceMinor,
              line.taxMinor,
              line.amountMinor,
              JSON.stringify(line.payload),
            ),
        ),
      );
      if (posting) statements.push(...posting.statements);
    }
    const changedPaymentIds = new Set(
      changed.filter((e) => e.entityType === "payments:transactions").map((e) => e.entityId),
    );
    const newlyAllocatedPaymentIds = new Set(
      changed
        .filter((e) => e.entityType === "payments:allocations")
        .map((e) => stringValue(parseObject(e.payloadJson)["paymentTransactionId"])),
    );
    // An inbound hybrid record may be present in authoritative_records but not the legacy
    // relational mirror. Insert the original confirmed collection before its first local
    // allocation, without ever updating any existing confirmed payment row.
    for (const entity of nextEntities.filter(
      (e) =>
        e.entityType === "payments:transactions" &&
        (changedPaymentIds.has(e.entityId) ||
          (newlyAllocatedPaymentIds.has(e.entityId) &&
            e.status === "CONFIRMED" &&
            (parseObject(e.payloadJson)["metadata"] as Record<string, unknown>)?.[
              "directPayment"
            ] === true)),
    )) {
      const payload = parseObject(entity.payloadJson);
      const branchId = stringValue(payload["branchId"]);
      const amountMinor = numberValue(payload["amountMinor"]);
      const unallocatedMinor = numberValue(payload["unallocatedAmountMinor"]);
      const paymentMethodId = stringValue(payload["paymentMethodId"]);
      const merchantReference = stringValue(payload["merchantReference"]);
      const occurredAt = stringValue(payload["occurredAt"]) ?? entity.createdAt;
      if (
        !branchId ||
        !branchByReference.has(branchId) ||
        amountMinor === null ||
        unallocatedMinor === null ||
        !paymentMethodId ||
        !merchantReference
      ) {
        throw new Error("Authoritative payment transaction is incomplete");
      }
      statements.push(
        this.db
          .prepare(
            `INSERT INTO payment_transactions
              (tenant_id,id,branch_id,intent_id,payment_method_id,provider_connection_id,direction,
               amount_minor,unallocated_amount_minor,currency,status,provider_transaction_id,
               merchant_reference,original_transaction_id,correlation_id,payload_json,occurred_at,
               confirmed_at,created_at)
             VALUES (?,?,?,NULL,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?)
             ON CONFLICT(tenant_id,id) ${
               changedPaymentIds.has(entity.entityId)
                 ? `DO UPDATE SET
               status=excluded.status,unallocated_amount_minor=excluded.unallocated_amount_minor,
               provider_transaction_id=excluded.provider_transaction_id,
               payload_json=excluded.payload_json,confirmed_at=excluded.confirmed_at`
                 : "DO NOTHING"
             }`,
          )
          .bind(
            tenantId,
            entity.entityId,
            branchId,
            paymentMethodId,
            stringValue(payload["providerConnectionId"]) ?? null,
            stringValue(payload["direction"]) ?? "COLLECTION",
            amountMinor,
            unallocatedMinor,
            stringValue(payload["currency"]) ?? tenant.default_currency,
            stringValue(payload["status"]) ?? "PENDING",
            stringValue(payload["providerTransactionId"]) ?? null,
            merchantReference,
            input.correlationId,
            entity.payloadJson,
            occurredAt,
            stringValue(payload["confirmedAt"]) ?? null,
            stringValue(payload["createdAt"]) ?? entity.createdAt,
          ),
      );
    }
    for (const entity of changed.filter((item) => item.entityType === "payments:allocations")) {
      const payload = parseObject(entity.payloadJson);
      if (invoiceLedger) {
        const transaction = nextEntities.find(
          (item) =>
            item.entityType === "payments:transactions" &&
            item.entityId === stringValue(payload["paymentTransactionId"]),
        );
        const payment = transaction ? parseObject(transaction.payloadJson) : undefined;
        const method = getConfigurationRepository()
          .listPaymentMethods(tenantId, false)
          .find((candidate) => candidate.id === stringValue(payment?.["paymentMethodId"]));
        await invoiceLedger.assertCollectionAccount(
          tenantId,
          String(payload["invoiceId"]),
          String(payload["branchId"]),
          String(payload["currency"]),
          method?.receivableAccountId,
        );
      }
      statements.push(
        this.db
          .prepare(
            `INSERT INTO payment_allocations
              (tenant_id,id,branch_id,payment_transaction_id,invoice_id,amount_minor,currency,
               payload_json,created_at)
             VALUES (?,?,?,?,?,?,?,'{}',?)
             ON CONFLICT(tenant_id,id) DO UPDATE SET amount_minor=excluded.amount_minor`,
          )
          .bind(
            tenantId,
            entity.entityId,
            stringValue(payload["branchId"]),
            stringValue(payload["paymentTransactionId"]),
            stringValue(payload["invoiceId"]),
            numberValue(payload["amountMinor"]),
            stringValue(payload["currency"]) ?? tenant.default_currency,
            stringValue(payload["createdAt"]) ?? entity.createdAt,
          ),
      );
    }
    for (const entity of changed.filter((item) => item.entityType === "payments:collections")) {
      const payload = parseObject(entity.payloadJson);
      statements.push(
        this.db
          .prepare(
            `INSERT INTO payment_collections
              (tenant_id,id,branch_id,payment_transaction_id,account_id,amount_minor,currency,
               collection_state,payload_json,collected_at,settled_at)
             VALUES (?,?,?,?,?,?,?,?,'{}',?,?)
             ON CONFLICT(tenant_id,id) DO UPDATE SET
               collection_state=excluded.collection_state,settled_at=excluded.settled_at`,
          )
          .bind(
            tenantId,
            entity.entityId,
            stringValue(payload["branchId"]),
            stringValue(payload["paymentTransactionId"]),
            stringValue(payload["accountId"]),
            numberValue(payload["amountMinor"]),
            stringValue(payload["currency"]) ?? tenant.default_currency,
            stringValue(payload["collectionState"]) ?? "IN_CLEARING",
            stringValue(payload["collectedAt"]) ?? entity.createdAt,
            stringValue(payload["settledAt"]) ?? null,
          ),
      );
    }
    for (const entity of changed.filter((item) => item.entityType === "payments:refunds")) {
      const payload = parseObject(entity.payloadJson);
      statements.push(
        this.db
          .prepare(
            `INSERT INTO payment_refunds
              (tenant_id,id,branch_id,original_transaction_id,provider_connection_id,amount_minor,
               currency,status,correlation_id,payload_json,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(tenant_id,id) DO UPDATE SET
               status=excluded.status,payload_json=excluded.payload_json,updated_at=excluded.updated_at`,
          )
          .bind(
            tenantId,
            entity.entityId,
            stringValue(payload["branchId"]),
            stringValue(payload["originalTransactionId"]),
            stringValue(payload["providerConnectionId"]) ?? null,
            numberValue(payload["amountMinor"]),
            stringValue(payload["currency"]) ?? tenant.default_currency,
            stringValue(payload["status"]) ?? "REQUESTED",
            input.correlationId,
            entity.payloadJson,
            stringValue(payload["createdAt"]) ?? entity.createdAt,
            entity.updatedAt,
          ),
      );
    }
    for (const entity of changed.filter((item) => item.entityType === "state:receipts")) {
      const payload = parseObject(entity.payloadJson);
      const at = stringValue(payload["issuedAt"]) ?? entity.createdAt;
      const scope = businessDate(entity, payload, at);
      const invoiceId = stringValue(payload["invoiceId"]);
      if (!invoiceId) throw new Error("Authoritative receipt invoice is missing");
      const reprints = Array.isArray(payload["reprints"]) ? payload["reprints"].length : 0;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO receipts
              (tenant_id,id,branch_id,receipt_number,invoice_id,payment_transaction_id,
               business_date,original,reprint_count,payload_json,created_at)
             VALUES (?,?,?,?,?,NULL,?,1,?,?,?)
             ON CONFLICT(tenant_id,id) DO UPDATE SET
               branch_id=excluded.branch_id,invoice_id=excluded.invoice_id,
               business_date=excluded.business_date,reprint_count=excluded.reprint_count,
               payload_json=excluded.payload_json`,
          )
          .bind(
            tenantId,
            entity.entityId,
            scope.branch.id,
            entity.entityId,
            invoiceId,
            scope.date,
            reprints,
            entity.payloadJson,
            at,
          ),
      );
    }
    for (const entity of changed.filter((item) => item.entityType === "payments:drawerSessions")) {
      const payload = parseObject(entity.payloadJson);
      const branchId = stringValue(payload["branchId"]);
      if (!branchId || !branchByReference.has(branchId))
        throw new Error("Drawer branch is invalid");
      statements.push(
        this.db
          .prepare(
            `INSERT INTO cash_drawer_sessions
              (tenant_id,id,branch_id,device_id,employee_id,status,opening_float_minor,
               expected_cash_minor,counted_cash_minor,variance_minor,version,payload_json,opened_at,closed_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?)
             ON CONFLICT(tenant_id,id) DO UPDATE SET
               status=excluded.status,expected_cash_minor=excluded.expected_cash_minor,
               counted_cash_minor=excluded.counted_cash_minor,variance_minor=excluded.variance_minor,
               version=cash_drawer_sessions.version+1,payload_json=excluded.payload_json,
               closed_at=excluded.closed_at`,
          )
          .bind(
            tenantId,
            entity.entityId,
            branchId,
            stringValue(payload["deviceId"]) ?? null,
            stringValue(payload["employeeId"]) ?? input.actor.id,
            stringValue(payload["status"]) ?? "OPEN",
            numberValue(payload["openingFloatMinor"]) ?? 0,
            numberValue(payload["expectedCashMinor"]) ?? 0,
            numberValue(payload["countedCashMinor"]),
            numberValue(payload["varianceMinor"]),
            entity.payloadJson,
            stringValue(payload["openedAt"]) ?? entity.createdAt,
            stringValue(payload["closedAt"]) ?? null,
          ),
      );
    }
    for (const entity of changed.filter((item) => item.entityType === "payments:exceptions")) {
      const payload = parseObject(entity.payloadJson);
      statements.push(
        this.db
          .prepare(
            `INSERT INTO reconciliation_exceptions
              (tenant_id,id,branch_id,source_type,source_id,amount_minor,currency,status,severity,
               payload_json,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(tenant_id,id) DO UPDATE SET
               status=excluded.status,severity=excluded.severity,amount_minor=excluded.amount_minor,
               payload_json=excluded.payload_json,updated_at=excluded.updated_at`,
          )
          .bind(
            tenantId,
            entity.entityId,
            stringValue(payload["branchId"]) ?? null,
            stringValue(payload["sourceType"]) ?? "PAYMENT",
            stringValue(payload["sourceId"]) ?? entity.entityId,
            numberValue(payload["amountMinor"]) ?? 0,
            stringValue(payload["currency"]) ?? tenant.default_currency,
            stringValue(payload["status"]) ?? "OPEN",
            stringValue(payload["severity"]) ?? "WARNING",
            entity.payloadJson,
            stringValue(payload["createdAt"]) ?? entity.createdAt,
            entity.updatedAt,
          ),
      );
    }
    for (const entity of changed.filter((item) => item.entityType === "payments:dayCloses")) {
      const payload = parseObject(entity.payloadJson);
      const branchId = stringValue(payload["branchId"]);
      const date = stringValue(payload["businessDate"]);
      if (!branchId || !date || !branchByReference.has(branchId)) {
        throw new Error("Day-close scope is invalid");
      }
      statements.push(
        this.db
          .prepare(
            `INSERT INTO day_closes
              (tenant_id,id,branch_id,business_date,status,version,payload_json,created_at,updated_at)
             VALUES (?,?,?,?,?,1,?,?,?)
             ON CONFLICT(tenant_id,id) DO UPDATE SET
               status=excluded.status,version=day_closes.version+1,
               payload_json=excluded.payload_json,updated_at=excluded.updated_at`,
          )
          .bind(
            tenantId,
            entity.entityId,
            branchId,
            date,
            stringValue(payload["status"]) ?? "OPEN",
            entity.payloadJson,
            stringValue(payload["createdAt"]) ?? entity.createdAt,
            entity.updatedAt,
          ),
      );
      const snapshot = isRecord(payload["snapshot"]) ? payload["snapshot"] : undefined;
      const report =
        snapshot && isRecord(snapshot["dailyReport"]) ? snapshot["dailyReport"] : undefined;
      const recipients =
        report && Array.isArray(report["recipientUserIds"])
          ? report["recipientUserIds"].filter((id): id is string => typeof id === "string")
          : [];
      if (payload["status"] === "CLOSED" && snapshot && report) {
        for (const recipientUserId of new Set(recipients)) {
          const key = `daily-closing:${entity.entityId}:r${snapshot["revision"]}:${recipientUserId}`;
          const jobId = `closing-email-${await sha256(key)}`;
          statements.push(
            this.db
              .prepare(
                `INSERT INTO worker_jobs
            (tenant_id,id,branch_id,job_type,payload_json,idempotency_key,correlation_id,status,attempt_count,max_attempts,scheduled_at,created_at,updated_at)
            VALUES (?,?,?,'DAILY_CLOSING_EMAIL',?,?,?,'PENDING',0,8,?,?,?)
            ON CONFLICT(tenant_id,idempotency_key) DO NOTHING`,
              )
              .bind(
                tenantId,
                jobId,
                branchId,
                JSON.stringify({
                  dayCloseId: entity.entityId,
                  revision: snapshot["revision"],
                  recipientUserId,
                }),
                key,
                input.correlationId,
                stamp,
                stamp,
                stamp,
              ),
          );
        }
      }
    }
    const standardLiabilities = new Map<string, string>();
    for (const entity of changed.filter((item) => item.entityType === "payments:journals")) {
      const payload = parseObject(entity.payloadJson);
      const sourceType = stringValue(payload["sourceType"]) ?? "PAYMENT_RECONCILIATION";
      // Invoice issuance owns revenue. House-account entries only track customer credit;
      // projecting their legacy revenue journal would book the same sale a second time.
      if (invoiceLedger && sourceType === "HOUSE_ACCOUNT") continue;
      if (
        ["GIFT_CARD_REDEMPTION", "VOUCHER_REDEMPTION", "LOYALTY_REDEMPTION"].includes(sourceType)
      ) {
        continue;
      }
      const lines = Array.isArray(payload["lines"]) ? payload["lines"].filter(isRecord) : [];
      const named = lines
        .map((line) => stringValue(line["accountId"]))
        .filter((id) => id && isStandardLiability(id) && !standardLiabilities.has(id)) as string[];
      for (const key of new Set(named)) {
        const found = await standardLiabilityAccount(this.db, {
          tenantId,
          key,
          branchId: stringValue(payload["branchId"]) ?? "",
          currency: tenant.default_currency,
          actorId: input.actor.id,
          stamp,
        });
        standardLiabilities.set(key, found.accountId);
        statements.push(...found.statements);
      }
      const sourceId = stringValue(payload["sourceId"]) ?? entity.entityId;
      const desiredStatus = stringValue(payload["status"]) ?? "DRAFT";
      const isNew = !currentByKey.has(`${entity.entityType}:${entity.entityId}`);
      if (!isNew) {
        throw new Error("Authoritative journal projection is immutable after creation");
      }
      statements.push(
        this.db
          .prepare(
            `INSERT INTO journal_entries
              (tenant_id,id,branch_id,source_type,source_id,business_date,status,description,
               correlation_id,payload_json,created_at,posted_at)
             VALUES (?,?,?,?,?,?,'DRAFT',?,?,?,?,NULL)`,
          )
          .bind(
            tenantId,
            entity.entityId,
            stringValue(payload["branchId"]) ?? null,
            sourceType,
            sourceId,
            stringValue(payload["businessDate"]) ?? stamp.slice(0, 10),
            stringValue(payload["description"]) ?? sourceType,
            input.correlationId,
            entity.payloadJson,
            stringValue(payload["createdAt"]) ?? entity.createdAt,
          ),
      );
      lines.forEach((line, index) => {
        const debit = numberValue(line["debitMinor"]) ?? 0;
        const credit = numberValue(line["creditMinor"]) ?? 0;
        if ((debit === 0) === (credit === 0)) {
          throw new Error("Authoritative journal line must contain exactly one debit or credit");
        }
        statements.push(
          this.db
            .prepare(
              `INSERT INTO journal_lines
                (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,
                 currency,payload_json) VALUES (?,?,?,?,?,?,?,'{}')`,
            )
            .bind(
              tenantId,
              entity.entityId,
              index + 1,
              standardLiabilities.get(stringValue(line["accountId"]) ?? "") ??
                stringValue(line["accountId"]),
              debit,
              credit,
              stringValue(line["currency"]) ?? tenant.default_currency,
            ),
        );
      });
      if (desiredStatus === "POSTED") {
        statements.push(
          this.db
            .prepare(
              "UPDATE journal_entries SET status='POSTED',posted_at=? WHERE tenant_id=? AND id=? AND status='DRAFT'",
            )
            .bind(stringValue(payload["postedAt"]) ?? entity.updatedAt, tenantId, entity.entityId),
        );
      } else if (desiredStatus !== "DRAFT") {
        throw new Error(`Unsupported authoritative journal status: ${desiredStatus}`);
      }
    }
    // Cash paid out of a till or spent as petty cash is booked as an expense once, when the
    // drawer movement is first recorded.
    const newPayouts = changed
      .filter(
        (entity) =>
          entity.entityType === "payments:cashMovements" &&
          !currentByKey.has(`${entity.entityType}:${entity.entityId}`),
      )
      .map((entity) => parseObject(entity.payloadJson))
      .filter(isTillPayout)
      .map((payload) => ({
        id: stringValue(payload["id"]) ?? "",
        ...(stringValue(payload["paymentTransactionId"])
          ? { paymentTransactionId: stringValue(payload["paymentTransactionId"]) }
          : {}),
        branchId: stringValue(payload["branchId"]) ?? "",
        type: stringValue(payload["type"]) ?? "",
        amountMinor: numberValue(payload["amountMinor"]) ?? 0,
        currency: stringValue(payload["currency"]) ?? tenant.default_currency,
        reason: stringValue(payload["reason"]) ?? "",
        actor: stringValue(payload["actor"]) ?? input.actor.name,
        timestamp: stringValue(payload["timestamp"]) ?? stamp,
      }));
    statements.push(
      ...(await tillPayoutJournalStatements(this.db, {
        tenantId,
        currency: tenant.default_currency,
        movements: newPayouts,
        branches: branchByReference,
        actorId: input.actor.id,
        correlationId: input.correlationId,
        stamp,
      })),
    );
    // A drawer counted short or over is booked once, when its count is first finalised.
    const finalDrawerStatuses = ["CLOSED", "APPROVED"];
    statements.push(
      ...(await drawerVarianceJournalStatements(this.db, {
        tenantId,
        currency: tenant.default_currency,
        drawers: changed
          .filter(
            (entity) =>
              entity.entityType === "payments:drawerSessions" &&
              !finalDrawerStatuses.includes(
                currentByKey.get(`${entity.entityType}:${entity.entityId}`)?.status ?? "",
              ),
          )
          .map((entity) => parseObject(entity.payloadJson))
          .filter((payload) => finalDrawerStatuses.includes(stringValue(payload["status"]) ?? ""))
          .map((payload) => ({
            id: stringValue(payload["id"]) ?? "",
            branchId: stringValue(payload["branchId"]) ?? "",
            varianceMinor: numberValue(payload["varianceMinor"]) ?? 0,
            currency: stringValue(payload["baseCurrency"]) ?? tenant.default_currency,
            closedAt: stringValue(payload["closedAt"]) ?? stamp,
            reason:
              stringValue(payload["varianceReason"]) ??
              stringValue(payload["approvalReason"]) ??
              "",
          })),
        branches: branchByReference,
        actorId: input.actor.id,
        correlationId: input.correlationId,
        stamp,
      })),
    );
    return statements;
  }

  private async legacyInventoryBridgeStatements(
    tenantId: string,
    nextEntities: PersistedEntity[],
    currentByKey: Map<string, AuthoritativeRow>,
    input: {
      actor: ServerActor;
      correlationId: string;
    },
    stamp: string,
  ) {
    const statements: D1PreparedStatement[] = [];
    const newMovements = nextEntities.filter(
      (entity) =>
        entity.entityType === "state:stockMovements" &&
        !currentByKey.has(`${entity.entityType}:${entity.entityId}`),
    );
    for (const entity of newMovements) {
      const payload = parseObject(entity.payloadJson);
      const sku = stringValue(payload["sku"]);
      const branchReference =
        entity.branchId ?? stringValue(payload["branchId"]) ?? stringValue(payload["branch"]);
      const movementType = legacyMovementType(stringValue(payload["type"]));
      const rawQuantity = numberValue(payload["quantity"]);
      const rawUnitCost = numberValue(payload["unitCost"]);
      if (
        !sku ||
        !branchReference ||
        !movementType ||
        rawQuantity === null ||
        rawUnitCost === null
      ) {
        statements.push(
          dataQualityStatement(
            this.db,
            tenantId,
            entity.entityId,
            "LEGACY_MOVEMENT_INVALID",
            "Legacy stock movement could not be normalized",
            stamp,
          ),
        );
        continue;
      }
      const branch = await this.db
        .prepare(
          `SELECT id,timezone,business_day_cutoff_minutes FROM branches
           WHERE tenant_id=? AND active=1 AND (id=? OR code=? OR name=?)
           ORDER BY CASE WHEN id=? THEN 0 WHEN code=? THEN 1 ELSE 2 END LIMIT 1`,
        )
        .bind(
          tenantId,
          branchReference,
          branchReference,
          branchReference,
          branchReference,
          branchReference,
        )
        .first<{ id: string; timezone: string; business_day_cutoff_minutes: number }>();
      const item = await this.db
        .prepare(
          "SELECT id,default_warehouse_id FROM inventory_items WHERE tenant_id=? AND sku=? AND active=1",
        )
        .bind(tenantId, sku)
        .first<{ id: string; default_warehouse_id: string | null }>();
      if (!branch || !item) {
        statements.push(
          dataQualityStatement(
            this.db,
            tenantId,
            entity.entityId,
            !branch ? "LEGACY_MOVEMENT_UNMAPPED_BRANCH" : "LEGACY_MOVEMENT_UNMAPPED_ITEM",
            !branch
              ? "Legacy stock movement branch is not mapped to an active branch"
              : `Legacy stock movement SKU ${sku} is not mapped to an inventory item`,
            stamp,
            branch?.id,
          ),
        );
        continue;
      }
      const warehouse = await this.db
        .prepare(
          `SELECT id FROM warehouses WHERE tenant_id=? AND branch_id=? AND active=1
           ORDER BY CASE WHEN id=? THEN 0 ELSE 1 END,id LIMIT 1`,
        )
        .bind(tenantId, branch.id, item.default_warehouse_id)
        .first<{ id: string }>();
      if (!warehouse) {
        statements.push(
          dataQualityStatement(
            this.db,
            tenantId,
            entity.entityId,
            "LEGACY_MOVEMENT_WAREHOUSE_MISSING",
            "Legacy stock movement has no active warehouse",
            stamp,
            branch.id,
          ),
        );
        continue;
      }
      const quantityMicro = Math.round(rawQuantity * QUANTITY_SCALE);
      const unitCostMinor = Math.round(rawUnitCost * 100);
      if (
        !Number.isSafeInteger(quantityMicro) ||
        quantityMicro === 0 ||
        !Number.isSafeInteger(unitCostMinor) ||
        unitCostMinor < 0
      ) {
        statements.push(
          dataQualityStatement(
            this.db,
            tenantId,
            entity.entityId,
            "LEGACY_MOVEMENT_PRECISION_INVALID",
            "Legacy stock movement exceeds normalized integer precision",
            stamp,
            branch.id,
          ),
        );
        continue;
      }
      const totalCostMinor = quantityCostMinor(quantityMicro, unitCostMinor);
      const occurredAt = stringValue(payload["createdAt"]) ?? entity.createdAt;
      const businessDate = authoritativeBusinessDate({
        occurredAt,
        timezone: branch.timezone,
        cutoffMinutes: branch.business_day_cutoff_minutes,
      });
      const movementId = `legacy:${entity.entityId}`;
      const idempotencyKey = `legacy-stock:${entity.entityId}`;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO inventory_movements
              (tenant_id,id,branch_id,warehouse_id,item_id,movement_type,quantity_minor,
               source_type,source_id,idempotency_key,correlation_id,payload_json,created_at,
               unit_cost_minor,total_cost_minor,business_date,occurred_at,actor_id,reason,negative_override)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
          )
          .bind(
            tenantId,
            movementId,
            branch.id,
            warehouse.id,
            item.id,
            movementType,
            quantityMicro,
            "TRANSACTION_STATE",
            stringValue(payload["sourceId"]) ??
              stringValue(payload["reference"]) ??
              entity.entityId,
            idempotencyKey,
            input.correlationId,
            JSON.stringify({ compatibilitySource: "PASS_5_TRANSACTION_STATE" }),
            occurredAt,
            unitCostMinor,
            totalCostMinor,
            businessDate,
            occurredAt,
            input.actor.id,
            stringValue(payload["reason"]) ?? null,
          ),
        this.db
          .prepare(
            `INSERT INTO inventory_recalculation_events
              (tenant_id,id,branch_id,event_type,entity_type,entity_id,idempotency_key,status,
               correlation_id,payload_json,created_at)
             VALUES (?,?,?,?,?,?,?,'PENDING',?,'{}',?)
             ON CONFLICT(tenant_id,idempotency_key) DO NOTHING`,
          )
          .bind(
            tenantId,
            crypto.randomUUID(),
            branch.id,
            "TRANSACTION_STATE_MOVEMENT",
            "INVENTORY_ITEM",
            item.id,
            `inventory-recalc:${idempotencyKey}`,
            input.correlationId,
            occurredAt,
          ),
      );
      const mapping = await this.db
        .prepare(
          `SELECT inventory_account_id,cogs_account_id,wastage_account_id,variance_account_id,
                  accounting_mode
           FROM inventory_account_mappings WHERE tenant_id=? AND active=1
             AND (branch_id=? OR branch_id IS NULL)
           ORDER BY CASE WHEN branch_id=? THEN 0 ELSE 1 END LIMIT 1`,
        )
        .bind(tenantId, branch.id, branch.id)
        .first<{
          inventory_account_id: string;
          cogs_account_id: string;
          wastage_account_id: string;
          variance_account_id: string;
          accounting_mode: string;
        }>();
      const accounts = legacyMovementAccounts(movementType, quantityMicro, mapping);
      const valueMinor = Math.abs(totalCostMinor);
      if (accounts && valueMinor > 0) {
        const tenant = await this.db
          .prepare("SELECT default_currency FROM tenants WHERE id=?")
          .bind(tenantId)
          .first<{ default_currency: string }>();
        if (!tenant?.default_currency) throw new Error("Tenant default currency is not configured");
        const journalId = `inventory:${movementId}`;
        statements.push(
          this.db
            .prepare(
              `INSERT INTO journal_entries
                (tenant_id,id,branch_id,source_type,source_id,business_date,status,description,
                 correlation_id,payload_json,created_at)
               VALUES (?,?,?,?,?,?,'DRAFT',?,?,'{}',?)`,
            )
            .bind(
              tenantId,
              journalId,
              branch.id,
              "INVENTORY_MOVEMENT",
              movementId,
              businessDate,
              `${movementType} inventory posting`,
              input.correlationId,
              occurredAt,
            ),
          this.db
            .prepare(
              `INSERT INTO journal_lines
                (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,currency,payload_json)
               VALUES (?,?,?,?,?,?,?,'{}')`,
            )
            .bind(tenantId, journalId, 1, accounts.debit, valueMinor, 0, tenant.default_currency),
          this.db
            .prepare(
              `INSERT INTO journal_lines
                (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,currency,payload_json)
               VALUES (?,?,?,?,?,?,?,'{}')`,
            )
            .bind(tenantId, journalId, 2, accounts.credit, 0, valueMinor, tenant.default_currency),
          this.db
            .prepare(
              "UPDATE journal_entries SET status='POSTED',posted_at=? WHERE tenant_id=? AND id=? AND status='DRAFT'",
            )
            .bind(occurredAt, tenantId, journalId),
        );
      } else if (!mapping) {
        statements.push(
          dataQualityStatement(
            this.db,
            tenantId,
            entity.entityId,
            "INVENTORY_ACCOUNT_MAPPING_MISSING",
            "Inventory movement posted without a configured accounting mapping",
            stamp,
            branch.id,
          ),
        );
      }
    }
    return statements;
  }

  private async crmTransactionBridgeStatements(
    tenantId: string,
    nextEntities: PersistedEntity[],
    currentByKey: Map<string, AuthoritativeRow>,
    input: {
      actor: ServerActor;
      correlationId: string;
      action: string;
      idempotencyKey: string;
    },
    stamp: string,
  ) {
    const statements: D1PreparedStatement[] = [];
    const deterministicallyAttributedOrders = new Set<string>();
    const tenant = await this.db
      .prepare("SELECT default_currency FROM tenants WHERE id=? AND active=1")
      .bind(tenantId)
      .first<{ default_currency: string }>();
    if (!tenant?.default_currency) {
      throw new ServerOperationError("VALIDATION_FAILED", 400, "Tenant currency is not configured");
    }

    const customerValueActionTypes: Record<string, string> = {
      applyVoucherRedemption: "VOUCHER",
      applyGiftCardRedemption: "GIFT_CARD",
      applyLoyaltyReward: "LOYALTY",
    };
    const guestValueTransaction =
      input.action === "createGuestOrder"
        ? nextEntities.find((entity) => {
            if (
              entity.entityType !== "payments:transactions" ||
              currentByKey.has(`${entity.entityType}:${entity.entityId}`)
            ) {
              return false;
            }
            const transaction = parseObject(entity.payloadJson);
            const metadata = isRecord(transaction["metadata"]) ? transaction["metadata"] : {};
            return transaction["status"] === "CONFIRMED" && Boolean(metadata["customerValueType"]);
          })
        : undefined;
    const guestValueMetadata = guestValueTransaction
      ? parseObject(guestValueTransaction.payloadJson)["metadata"]
      : undefined;
    const expectedValueType =
      customerValueActionTypes[input.action] ??
      (isRecord(guestValueMetadata)
        ? stringValue(guestValueMetadata["customerValueType"])
        : undefined);
    if (expectedValueType) {
      const valueTransactions = nextEntities.filter((entity) => {
        if (
          entity.entityType !== "payments:transactions" ||
          currentByKey.has(`${entity.entityType}:${entity.entityId}`)
        ) {
          return false;
        }
        const transaction = parseObject(entity.payloadJson);
        const metadata = isRecord(transaction["metadata"]) ? transaction["metadata"] : {};
        return (
          transaction["status"] === "CONFIRMED" &&
          transaction["direction"] === "COLLECTION" &&
          metadata["customerValueType"] === expectedValueType
        );
      });
      if (valueTransactions.length !== 1) {
        throw new ServerOperationError(
          "INVALID_STATE_TRANSITION",
          409,
          "Customer-value redemption did not produce exactly one confirmed transaction",
        );
      }
      for (const entity of valueTransactions) {
        const transaction = parseObject(entity.payloadJson);
        const metadata = isRecord(transaction["metadata"]) ? transaction["metadata"] : {};
        const valueType = stringValue(metadata["customerValueType"]);
        const valueId = stringValue(metadata["customerValueId"]);
        const amountMinor = numberValue(transaction["amountMinor"]);
        const currency = stringValue(transaction["currency"]);
        const branchId = entity.branchId ?? stringValue(transaction["branchId"]);
        const invoiceId = stringValue(transaction["merchantReference"]);
        const orderId = stringValue(metadata["orderId"]);
        const customerId = stringValue(metadata["customerId"]);
        const debitAccountId = stringValue(metadata["debitAccountId"]);
        const receivableAccountId = stringValue(metadata["receivableAccountId"]);
        const businessDate = stringValue(metadata["businessDate"]);
        if (
          !valueType ||
          !valueId ||
          amountMinor === null ||
          !Number.isSafeInteger(amountMinor) ||
          amountMinor <= 0 ||
          !currency ||
          !branchId ||
          !invoiceId ||
          !orderId ||
          !debitAccountId ||
          !receivableAccountId ||
          !businessDate
        ) {
          throw new ServerOperationError(
            "VALIDATION_FAILED",
            400,
            "Authoritative customer-value transaction is incomplete",
          );
        }
        const journalId = `crm-value:${entity.entityId}`;
        const ledgerId = `crm-value-ledger:${entity.entityId}`;
        if (valueType === "GIFT_CARD") {
          statements.push(
            this.db
              .prepare(
                `INSERT INTO gift_card_ledger
                  (tenant_id,id,gift_card_id,branch_id,entry_type,amount_minor,currency,
                   source_type,source_id,actor_id,business_date,reason,idempotency_key,
                   correlation_id,journal_entry_id,created_at)
                 VALUES (?,?,?,?,'REDEEM',? ,?,'PAYMENT_TRANSACTION',?,?,?,
                   'Gift card redeemed through authoritative payment',?,?,?,?)`,
              )
              .bind(
                tenantId,
                ledgerId,
                valueId,
                branchId,
                -amountMinor,
                currency,
                entity.entityId,
                input.actor.id,
                businessDate,
                `${input.action}:${input.idempotencyKey}`,
                input.correlationId,
                journalId,
                stamp,
              ),
            this.db
              .prepare(
                `UPDATE gift_cards SET status=CASE WHEN (SELECT COALESCE(SUM(amount_minor),0)
                   FROM gift_card_ledger WHERE tenant_id=? AND gift_card_id=?)=0
                   THEN 'REDEEMED' ELSE 'ACTIVE' END,updated_at=?
                 WHERE tenant_id=? AND id=?`,
              )
              .bind(tenantId, valueId, stamp, tenantId, valueId),
          );
        } else if (valueType === "VOUCHER") {
          const voucherIssueId = stringValue(metadata["voucherIssueId"]);
          statements.push(
            this.db
              .prepare(
                `INSERT INTO voucher_redemptions
                  (tenant_id,id,voucher_definition_id,voucher_issue_id,customer_id,branch_id,
                   order_id,invoice_id,channel,discount_minor,currency,status,actor_id,
                   idempotency_key,correlation_id,redeemed_at)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,'CONFIRMED',?,?,?,?)`,
              )
              .bind(
                tenantId,
                ledgerId,
                valueId,
                voucherIssueId ?? null,
                customerId ?? null,
                branchId,
                orderId,
                invoiceId,
                stringValue(metadata["channel"]) ?? "UNSPECIFIED",
                amountMinor,
                currency,
                input.actor.id,
                `${input.action}:${input.idempotencyKey}`,
                input.correlationId,
                stamp,
              ),
          );
          if (voucherIssueId) {
            statements.push(
              this.db
                .prepare(
                  `UPDATE voucher_issues SET status=CASE WHEN EXISTS (
                     SELECT 1 FROM voucher_redemptions r JOIN voucher_definitions d
                       ON d.tenant_id=r.tenant_id AND d.id=r.voucher_definition_id
                     WHERE r.tenant_id=? AND r.id=? AND r.status='CONFIRMED' AND d.single_use=1)
                     THEN 'REDEEMED' ELSE status END WHERE tenant_id=? AND id=?`,
                )
                .bind(tenantId, ledgerId, tenantId, voucherIssueId),
            );
          }
          const campaign = await this.db
            .prepare(
              `SELECT c.id FROM voucher_definitions v JOIN campaigns c
                 ON c.tenant_id=v.tenant_id AND c.id=v.campaign_id
               WHERE v.tenant_id=? AND v.id=? AND c.status<>'CANCELLED'`,
            )
            .bind(tenantId, valueId)
            .first<{ id: string }>();
          if (campaign) {
            const delivery = customerId
              ? await this.db
                  .prepare(
                    `SELECT d.id FROM campaign_deliveries d JOIN campaign_audiences a
                       ON a.tenant_id=d.tenant_id AND a.id=d.audience_id
                     WHERE d.tenant_id=? AND d.campaign_id=? AND a.customer_id=?
                       AND d.status IN ('SENT','DELIVERED')
                     ORDER BY COALESCE(d.delivered_at,d.sent_at,d.updated_at) DESC LIMIT 1`,
                  )
                  .bind(tenantId, campaign.id, customerId)
                  .first<{ id: string }>()
              : null;
            deterministicallyAttributedOrders.add(orderId);
            statements.push(
              this.db
                .prepare(
                  `INSERT INTO campaign_events
                    (tenant_id,id,campaign_id,delivery_id,customer_id,event_type,provider_event_id,
                     attribution_type,source_type,source_id,payload_json,occurred_at,created_at)
                   VALUES (?,?,?,?,?,'CONVERSION',?,'ATTRIBUTED_BY_RULE','ORDER',?,?,?,?)
                   ON CONFLICT(tenant_id,provider_event_id) DO NOTHING`,
                )
                .bind(
                  tenantId,
                  `campaign-voucher:${entity.entityId}`,
                  campaign.id,
                  delivery?.id ?? null,
                  customerId ?? null,
                  `voucher-conversion:${entity.entityId}`,
                  orderId,
                  JSON.stringify({
                    evidence: "CAMPAIGN_VOUCHER_REDEMPTION",
                    voucherDefinitionId: valueId,
                  }),
                  stamp,
                  stamp,
                ),
            );
          }
        } else if (valueType === "LOYALTY") {
          const programId = stringValue(metadata["programId"]);
          const points = numberValue(metadata["points"]);
          if (
            !customerId ||
            !programId ||
            points === null ||
            !Number.isSafeInteger(points) ||
            points <= 0
          ) {
            throw new ServerOperationError(
              "VALIDATION_FAILED",
              400,
              "Loyalty redemption is incomplete",
            );
          }
          statements.push(
            this.db
              .prepare(
                `INSERT INTO loyalty_ledger
                  (tenant_id,id,customer_id,program_id,branch_id,entry_type,points,source_type,
                   source_id,business_date,reason,actor_id,correlation_id,idempotency_key,created_at)
                 VALUES (?,?,?,?,?,'REDEEM',?,'PAYMENT_TRANSACTION',?,?,'Reward redeemed at checkout',?,?,?,?)`,
              )
              .bind(
                tenantId,
                ledgerId,
                customerId,
                programId,
                branchId,
                -points,
                entity.entityId,
                businessDate,
                input.actor.id,
                input.correlationId,
                `${input.action}:${input.idempotencyKey}`,
                stamp,
              ),
          );
        }
        statements.push(
          this.db
            .prepare(
              `INSERT INTO journal_entries
                (tenant_id,id,branch_id,source_type,source_id,business_date,status,description,
                 correlation_id,payload_json,created_at)
               VALUES (?,?,?,?,?,?,'DRAFT',?,?,'{}',?)`,
            )
            .bind(
              tenantId,
              journalId,
              branchId,
              `${valueType}_REDEMPTION`,
              entity.entityId,
              businessDate,
              `${valueType.replace("_", " ")} redemption`,
              input.correlationId,
              stamp,
            ),
          this.db
            .prepare(
              `INSERT INTO journal_lines
                (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,currency,payload_json)
               VALUES (?,?,?,?,?,0,?,'{}')`,
            )
            .bind(tenantId, journalId, 1, debitAccountId, amountMinor, currency),
          this.db
            .prepare(
              `INSERT INTO journal_lines
                (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,currency,payload_json)
               VALUES (?,?,?,?,0,?,?, '{}')`,
            )
            .bind(tenantId, journalId, 2, receivableAccountId, amountMinor, currency),
          this.db
            .prepare(
              "UPDATE journal_entries SET status='POSTED',posted_at=? WHERE tenant_id=? AND id=? AND status='DRAFT'",
            )
            .bind(stamp, tenantId, journalId),
          this.db
            .prepare(
              `INSERT INTO audit_events
                (tenant_id,id,branch_id,actor_id,device_id,action,entity_type,entity_id,reason,
                 correlation_id,session_id,metadata_json,created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .bind(
              tenantId,
              crypto.randomUUID(),
              branchId,
              input.actor.id,
              input.actor.deviceId ?? null,
              `${valueType}_REDEEMED_AT_CHECKOUT`,
              "PAYMENT_TRANSACTION",
              entity.entityId,
              "Authoritative customer-value redemption",
              input.correlationId,
              input.actor.sessionId ?? null,
              JSON.stringify({ valueType, valueId, amountMinor, currency }),
              stamp,
            ),
        );
      }
    }

    const completedOrders = nextEntities.filter((entity) => {
      if (entity.entityType !== "state:orders") return false;
      const next = parseObject(entity.payloadJson);
      const current = currentByKey.get(`${entity.entityType}:${entity.entityId}`);
      const before = current ? parseObject(current.payload_json) : {};
      return isCompletedCustomerOrder(next) && !isCompletedCustomerOrder(before);
    });

    for (const entity of completedOrders) {
      const order = parseObject(entity.payloadJson);
      const customerId = stringValue(order["customerId"]);
      const branchId = entity.branchId ?? stringValue(order["branchId"]);
      if (!customerId || !branchId) continue;
      const [customer, branch] = await Promise.all([
        this.db
          .prepare("SELECT id,status FROM customers WHERE tenant_id=? AND id=?")
          .bind(tenantId, customerId)
          .first<{ id: string; status: string }>(),
        this.db
          .prepare(
            `SELECT id,brand_id,timezone,business_day_cutoff_minutes FROM branches
             WHERE tenant_id=? AND id=? AND active=1`,
          )
          .bind(tenantId, branchId)
          .first<{
            id: string;
            brand_id: string | null;
            timezone: string;
            business_day_cutoff_minutes: number;
          }>(),
      ]);
      if (!customer || customer.status === "BLOCKED") {
        throw new ServerOperationError(
          "TENANT_SCOPE_VIOLATION",
          403,
          "Linked customer is unavailable for this tenant",
        );
      }
      if (!branch) {
        throw new ServerOperationError(
          "TENANT_SCOPE_VIOLATION",
          403,
          "Order branch is unavailable",
        );
      }
      const occurredAt = stringValue(order["updatedAt"]) ?? entity.updatedAt;
      const businessDate = authoritativeBusinessDate({
        occurredAt,
        timezone: branch.timezone,
        cutoffMinutes: branch.business_day_cutoff_minutes,
      });
      const total = numberValue(order["total"]);
      if (total === null || total < 0) {
        throw new ServerOperationError(
          "VALIDATION_FAILED",
          400,
          "Completed order total is invalid",
        );
      }
      const grossMinor = parseMajorAmount(total, tenant.default_currency);
      const bill = nextEntities.find((candidate) => {
        if (candidate.entityType !== "state:bills") return false;
        return stringValue(parseObject(candidate.payloadJson)["orderId"]) === entity.entityId;
      });
      const discountMinor = bill
        ? nextEntities.reduce((sum, candidate) => {
            if (candidate.entityType !== "payments:transactions") return sum;
            const payment = parseObject(candidate.payloadJson);
            const metadata = isRecord(payment["metadata"]) ? payment["metadata"] : {};
            return payment["status"] === "CONFIRMED" &&
              payment["direction"] === "COLLECTION" &&
              payment["merchantReference"] === bill.entityId &&
              ["VOUCHER", "LOYALTY"].includes(String(metadata["customerValueType"] ?? ""))
              ? sum + (numberValue(payment["amountMinor"]) ?? 0)
              : sum;
          }, 0)
        : 0;
      const netMinor = Math.max(0, grossMinor - discountMinor);
      const channel = stringValue(order["channel"]) ?? "UNSPECIFIED";
      const lines = Array.isArray(order["lines"]) ? order["lines"] : [];
      const itemSummary = lines.flatMap((line) => {
        if (!isRecord(line)) return [];
        const name = stringValue(line["name"]);
        const quantity = numberValue(line["quantity"]);
        return name && quantity !== null ? [{ name, quantity }] : [];
      });
      const linkId = `crm-order:${entity.entityId}`;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO customer_transaction_links
              (tenant_id,id,customer_id,branch_id,source_type,source_id,link_source,business_date,
               currency,gross_minor,net_minor,refund_minor,discount_minor,completed,channel,
               item_summary_json,correlation_id,created_at,updated_at)
             VALUES (?,?,?,?,'ORDER',?,'POS_SELECTED',?,?,?,?,0,?,1,?,?,?,?,?)
             ON CONFLICT(tenant_id,source_type,source_id) DO NOTHING`,
          )
          .bind(
            tenantId,
            linkId,
            customerId,
            branchId,
            entity.entityId,
            businessDate,
            tenant.default_currency,
            grossMinor,
            netMinor,
            discountMinor,
            channel,
            JSON.stringify(itemSummary),
            input.correlationId,
            occurredAt,
            occurredAt,
          ),
        this.db
          .prepare(
            `UPDATE customers SET last_activity_at=CASE
               WHEN last_activity_at IS NULL OR last_activity_at<? THEN ? ELSE last_activity_at END,
               updated_at=? WHERE tenant_id=? AND id=?`,
          )
          .bind(occurredAt, occurredAt, stamp, tenantId, customerId),
        this.db
          .prepare(
            `INSERT INTO customer_journey_events
              (tenant_id,id,customer_id,branch_id,event_type,source_type,source_id,summary,
               occurred_at,created_at)
             VALUES (?,? ,?,?,'ORDER_COMPLETED','ORDER',?,'Completed customer order',?,?)
             ON CONFLICT(tenant_id,event_type,source_type,source_id) DO NOTHING`,
          )
          .bind(
            tenantId,
            `journey-order:${entity.entityId}`,
            customerId,
            branchId,
            entity.entityId,
            occurredAt,
            stamp,
          ),
        this.db
          .prepare(
            `INSERT INTO crm_recalculation_events
              (tenant_id,id,branch_id,event_type,entity_type,entity_id,idempotency_key,status,
               correlation_id,payload_json,created_at)
             VALUES (?,?,?,'ORDER_COMPLETED','CUSTOMER',?,?,'PENDING',?,'{}',?)
             ON CONFLICT(tenant_id,idempotency_key) DO NOTHING`,
          )
          .bind(
            tenantId,
            crypto.randomUUID(),
            branchId,
            customerId,
            `crm-recalc:order:${entity.entityId}`,
            input.correlationId,
            stamp,
          ),
        this.db
          .prepare(
            `INSERT INTO audit_events
              (tenant_id,id,branch_id,actor_id,device_id,action,entity_type,entity_id,reason,
               correlation_id,session_id,metadata_json,created_at)
             VALUES (?,?,?,?,?,'CRM_CUSTOMER_TRANSACTION_LINKED','CUSTOMER_TRANSACTION_LINK',?,
               'Completed authoritative order',?,?,'{}',?)`,
          )
          .bind(
            tenantId,
            crypto.randomUUID(),
            branchId,
            input.actor.id,
            input.actor.deviceId ?? null,
            linkId,
            input.correlationId,
            input.actor.sessionId ?? null,
            stamp,
          ),
      );

      if (!deterministicallyAttributedOrders.has(entity.entityId)) {
        const crmFlag = await this.db
          .prepare(
            `SELECT configuration_json FROM feature_flags
             WHERE tenant_id=? AND key='crm.enabled' AND enabled=1`,
          )
          .bind(tenantId)
          .first<{ configuration_json: string }>();
        const crmConfiguration = crmFlag ? parseObject(crmFlag.configuration_json) : {};
        const attributionWindowDays = numberValue(
          crmConfiguration["campaignAttributionWindowDays"],
        );
        if (
          attributionWindowDays !== null &&
          Number.isSafeInteger(attributionWindowDays) &&
          attributionWindowDays > 0 &&
          attributionWindowDays <= 365
        ) {
          const occurredAtMs = Date.parse(occurredAt);
          if (Number.isFinite(occurredAtMs)) {
            const windowStart = new Date(
              occurredAtMs - attributionWindowDays * 86_400_000,
            ).toISOString();
            const correlated = await this.db
              .prepare(
                `SELECT d.id AS delivery_id,d.campaign_id,
                        COALESCE(d.delivered_at,d.sent_at,d.updated_at) AS evidence_at
                 FROM campaign_deliveries d JOIN campaign_audiences a
                   ON a.tenant_id=d.tenant_id AND a.id=d.audience_id
                 JOIN campaigns c ON c.tenant_id=d.tenant_id AND c.id=d.campaign_id
                 WHERE d.tenant_id=? AND a.customer_id=? AND d.status IN ('SENT','DELIVERED')
                   AND c.status IN ('ACTIVE','COMPLETED')
                   AND COALESCE(d.delivered_at,d.sent_at,d.updated_at)>=?
                   AND COALESCE(d.delivered_at,d.sent_at,d.updated_at)<=?
                   AND (c.branch_scope_json='[]' OR EXISTS (
                     SELECT 1 FROM json_each(c.branch_scope_json) WHERE value=?))
                 ORDER BY evidence_at DESC,d.id DESC LIMIT 1`,
              )
              .bind(tenantId, customerId, windowStart, occurredAt, branchId)
              .first<{ delivery_id: string; campaign_id: string; evidence_at: string }>();
            if (correlated) {
              statements.push(
                this.db
                  .prepare(
                    `INSERT INTO campaign_events
                      (tenant_id,id,campaign_id,delivery_id,customer_id,event_type,
                       provider_event_id,attribution_type,source_type,source_id,payload_json,
                       occurred_at,created_at)
                     VALUES (?,?,?,?,?,'CONVERSION',?,'CORRELATED','ORDER',?,?,?,?)
                     ON CONFLICT(tenant_id,provider_event_id) DO NOTHING`,
                  )
                  .bind(
                    tenantId,
                    `campaign-correlated:${entity.entityId}`,
                    correlated.campaign_id,
                    correlated.delivery_id,
                    customerId,
                    `correlated-order:${entity.entityId}`,
                    entity.entityId,
                    JSON.stringify({
                      evidence: "ORDER_WITHIN_CONFIGURED_POST_DELIVERY_WINDOW",
                      evidenceAt: correlated.evidence_at,
                      windowDays: attributionWindowDays,
                      causalClaim: false,
                    }),
                    occurredAt,
                    stamp,
                  ),
              );
            }
          }
        }
      }

      const programs = await this.db
        .prepare(
          `SELECT id,earning_type,spend_minor_per_point,minimum_spend_minor,rounding_policy,
                  expiry_type,expiry_days,expiry_date,eligible_branches_json,eligible_channels_json
           FROM loyalty_programs WHERE tenant_id=? AND status='ACTIVE' AND effective_from<=?
             AND (expires_at IS NULL OR expires_at>?)
             AND (scope_type='TENANT' OR (scope_type='BRAND' AND brand_id=?)
               OR (scope_type='BRANCH' AND branch_id=?))`,
        )
        .bind(tenantId, occurredAt, occurredAt, branch.brand_id ?? "", branchId)
        .all<CrmLoyaltyProgramRow>();
      for (const program of programs.results ?? []) {
        if (
          !crmProgramEligible(program, branchId, channel) ||
          netMinor < program.minimum_spend_minor
        ) {
          continue;
        }
        const tier = await this.db
          .prepare(
            `SELECT t.points_multiplier_numerator,t.points_multiplier_denominator
             FROM customer_loyalty_memberships m JOIN loyalty_tiers t
               ON t.tenant_id=m.tenant_id AND t.id=m.tier_id
             WHERE m.tenant_id=? AND m.customer_id=? AND m.program_id=?
               AND m.status='ACTIVE' LIMIT 1`,
          )
          .bind(tenantId, customerId, program.id)
          .first<{ points_multiplier_numerator: number; points_multiplier_denominator: number }>();
        const points = crmEarnedPoints(program, netMinor, tier);
        if (points <= 0) continue;
        statements.push(
          this.db
            .prepare(
              `INSERT INTO loyalty_ledger
                (tenant_id,id,customer_id,program_id,branch_id,entry_type,points,source_type,
                 source_id,business_date,expires_at,reason,actor_id,correlation_id,idempotency_key,
                 created_at)
               VALUES (?,?,?,?,?,'EARN',?,'ORDER',?,?,?,?,?,?,?,?)
               ON CONFLICT(tenant_id,idempotency_key) DO NOTHING`,
            )
            .bind(
              tenantId,
              crypto.randomUUID(),
              customerId,
              program.id,
              branchId,
              points,
              entity.entityId,
              businessDate,
              crmPointsExpiry(program, occurredAt),
              "Completed paid transaction",
              input.actor.id,
              input.correlationId,
              `crm-order-earn:${entity.entityId}:${program.id}`,
              occurredAt,
            ),
        );
      }
    }

    const confirmedRefunds = nextEntities.filter((entity) => {
      if (entity.entityType !== "payments:refunds") return false;
      const next = parseObject(entity.payloadJson);
      const current = currentByKey.get(`${entity.entityType}:${entity.entityId}`);
      const before = current ? parseObject(current.payload_json) : {};
      return next["status"] === "CONFIRMED" && before["status"] !== "CONFIRMED";
    });
    for (const refundEntity of confirmedRefunds) {
      const refund = parseObject(refundEntity.payloadJson);
      const originalTransactionId = stringValue(refund["originalTransactionId"]);
      const refundAmountMinor = numberValue(refund["amountMinor"]);
      const currency = stringValue(refund["currency"]);
      if (
        !originalTransactionId ||
        refundAmountMinor === null ||
        !Number.isSafeInteger(refundAmountMinor) ||
        refundAmountMinor <= 0 ||
        !currency
      ) {
        throw new ServerOperationError("VALIDATION_FAILED", 400, "Confirmed refund is incomplete");
      }
      const originalEntity = nextEntities.find(
        (candidate) =>
          candidate.entityType === "payments:transactions" &&
          candidate.entityId === originalTransactionId,
      );
      if (!originalEntity) {
        throw new ServerOperationError(
          "INVALID_STATE_TRANSITION",
          409,
          "Original payment is unavailable",
        );
      }
      const original = parseObject(originalEntity.payloadJson);
      const originalAmountMinor = numberValue(original["amountMinor"]);
      const originalMetadata = isRecord(original["metadata"]) ? original["metadata"] : {};
      if (!originalAmountMinor || originalAmountMinor < refundAmountMinor) {
        throw new ServerOperationError(
          "INVALID_STATE_TRANSITION",
          409,
          "Refund exceeds original payment",
        );
      }
      const allocations = nextEntities
        .filter((candidate) => {
          if (candidate.entityType !== "payments:allocations") return false;
          return (
            stringValue(parseObject(candidate.payloadJson)["paymentTransactionId"]) ===
            originalTransactionId
          );
        })
        .map((candidate) => ({ entity: candidate, payload: parseObject(candidate.payloadJson) }));
      let distributedMinor = 0;
      for (const [index, allocation] of allocations.entries()) {
        const invoiceId = stringValue(allocation.payload["invoiceId"]);
        const allocatedMinor = numberValue(allocation.payload["amountMinor"]);
        if (!invoiceId || allocatedMinor === null || allocatedMinor <= 0) continue;
        const shareMinor =
          index === allocations.length - 1
            ? refundAmountMinor - distributedMinor
            : Math.floor((refundAmountMinor * allocatedMinor) / originalAmountMinor);
        distributedMinor += shareMinor;
        if (shareMinor <= 0) continue;
        const billEntity = nextEntities.find(
          (candidate) => candidate.entityType === "state:bills" && candidate.entityId === invoiceId,
        );
        const bill = billEntity ? parseObject(billEntity.payloadJson) : {};
        const orderIds = Array.isArray(bill["orderIds"])
          ? bill["orderIds"].filter((value): value is string => typeof value === "string")
          : [];
        for (const orderId of orderIds) {
          const orderEntity = nextEntities.find(
            (candidate) =>
              candidate.entityType === "state:orders" && candidate.entityId === orderId,
          );
          const order = orderEntity ? parseObject(orderEntity.payloadJson) : {};
          const customerId = stringValue(order["customerId"]);
          const branchId =
            refundEntity.branchId ??
            stringValue(refund["branchId"]) ??
            stringValue(order["branchId"]);
          const orderTotal = numberValue(order["total"]);
          const orderGrossMinor = orderTotal === null ? 0 : parseMajorAmount(orderTotal, currency);
          if (!customerId || !branchId || orderGrossMinor <= 0) continue;
          statements.push(
            this.db
              .prepare(
                `UPDATE customer_transaction_links SET refund_minor=refund_minor+?,
                   net_minor=MAX(0,net_minor-?),updated_at=?
                 WHERE tenant_id=? AND source_type='ORDER' AND source_id=? AND customer_id=?`,
              )
              .bind(shareMinor, shareMinor, stamp, tenantId, orderId, customerId),
            this.db
              .prepare(
                `INSERT INTO customer_journey_events
                  (tenant_id,id,customer_id,branch_id,event_type,source_type,source_id,summary,
                   occurred_at,created_at)
                 VALUES (?,?,?,?,'REFUND_CONFIRMED','REFUND',?,'Confirmed payment refund',?,?)
                 ON CONFLICT(tenant_id,event_type,source_type,source_id) DO NOTHING`,
              )
              .bind(
                tenantId,
                `journey-refund:${refundEntity.entityId}:${orderId}`,
                customerId,
                branchId,
                `${refundEntity.entityId}:${orderId}`,
                stamp,
                stamp,
              ),
            this.db
              .prepare(
                `INSERT INTO crm_recalculation_events
                  (tenant_id,id,branch_id,event_type,entity_type,entity_id,idempotency_key,status,
                   correlation_id,payload_json,created_at)
                 VALUES (?,?,?,'REFUND_CONFIRMED','CUSTOMER',?,?,'PENDING',?,'{}',?)
                 ON CONFLICT(tenant_id,idempotency_key) DO NOTHING`,
              )
              .bind(
                tenantId,
                crypto.randomUUID(),
                branchId,
                customerId,
                `crm-recalc:refund:${refundEntity.entityId}:${orderId}`,
                input.correlationId,
                stamp,
              ),
          );
          const earns = await this.db
            .prepare(
              `SELECT id,program_id,points FROM loyalty_ledger
               WHERE tenant_id=? AND customer_id=? AND source_type='ORDER' AND source_id=?
                 AND entry_type='EARN'`,
            )
            .bind(tenantId, customerId, orderId)
            .all<{ id: string; program_id: string; points: number }>();
          for (const earn of earns.results ?? []) {
            const points =
              shareMinor >= orderGrossMinor
                ? earn.points
                : Math.min(earn.points, Math.ceil((earn.points * shareMinor) / orderGrossMinor));
            if (points <= 0) continue;
            statements.push(
              this.db
                .prepare(
                  `INSERT INTO loyalty_ledger
                    (tenant_id,id,customer_id,program_id,branch_id,entry_type,points,source_type,
                     source_id,source_entry_id,business_date,reason,actor_id,correlation_id,
                     idempotency_key,created_at)
                   VALUES (?,?,?,?,?,'REVERSAL',?,'REFUND',?,?,?,'Points reversed for confirmed refund',?,?,?,?)
                   ON CONFLICT(tenant_id,idempotency_key) DO NOTHING`,
                )
                .bind(
                  tenantId,
                  `loyalty-refund:${refundEntity.entityId}:${earn.id}`,
                  customerId,
                  earn.program_id,
                  branchId,
                  -points,
                  refundEntity.entityId,
                  earn.id,
                  stamp.slice(0, 10),
                  input.actor.id,
                  input.correlationId,
                  `loyalty-refund:${refundEntity.entityId}:${earn.id}`,
                  stamp,
                ),
            );
          }
          if (refundAmountMinor >= originalAmountMinor) {
            const restorableVouchers = await this.db
              .prepare(
                `SELECT r.id,r.voucher_definition_id,r.voucher_issue_id,r.customer_id,r.branch_id,
                        r.order_id,r.invoice_id,r.channel,r.discount_minor,r.currency
                 FROM voucher_redemptions r JOIN voucher_definitions d
                   ON d.tenant_id=r.tenant_id AND d.id=r.voucher_definition_id
                 WHERE r.tenant_id=? AND r.order_id=? AND r.status='CONFIRMED'
                   AND d.refund_policy='RESTORE_ON_FULL_REFUND'`,
              )
              .bind(tenantId, orderId)
              .all<Record<string, unknown>>();
            for (const voucher of restorableVouchers.results ?? []) {
              const reversalId = `voucher-refund:${refundEntity.entityId}:${String(voucher["id"])}`;
              statements.push(
                this.db
                  .prepare(
                    `INSERT INTO voucher_redemptions
                      (tenant_id,id,voucher_definition_id,voucher_issue_id,customer_id,branch_id,
                       order_id,invoice_id,channel,discount_minor,currency,status,source_redemption_id,
                       actor_id,idempotency_key,correlation_id,redeemed_at)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,'REVERSED',?,?,?,?,?)
                     ON CONFLICT(tenant_id,idempotency_key) DO NOTHING`,
                  )
                  .bind(
                    tenantId,
                    reversalId,
                    voucher["voucher_definition_id"],
                    voucher["voucher_issue_id"],
                    voucher["customer_id"],
                    voucher["branch_id"],
                    voucher["order_id"],
                    voucher["invoice_id"],
                    voucher["channel"],
                    voucher["discount_minor"],
                    voucher["currency"],
                    voucher["id"],
                    input.actor.id,
                    reversalId,
                    input.correlationId,
                    stamp,
                  ),
              );
              if (voucher["voucher_issue_id"]) {
                statements.push(
                  this.db
                    .prepare(
                      "UPDATE voucher_issues SET status='ACTIVE' WHERE tenant_id=? AND id=? AND status='REDEEMED'",
                    )
                    .bind(tenantId, voucher["voucher_issue_id"]),
                );
              }
            }
          }
          const attributed = await this.db
            .prepare(
              `SELECT id,campaign_id,delivery_id,attribution_type FROM campaign_events
               WHERE tenant_id=? AND customer_id=? AND source_type='ORDER' AND source_id=?
                 AND event_type IN ('CONVERSION','REDEMPTION')`,
            )
            .bind(tenantId, customerId, orderId)
            .all<{
              id: string;
              campaign_id: string;
              delivery_id: string | null;
              attribution_type: "ATTRIBUTED_BY_RULE" | "CORRELATED" | "UNKNOWN" | null;
            }>();
          for (const event of attributed.results ?? []) {
            statements.push(
              this.db
                .prepare(
                  `INSERT INTO campaign_events
                    (tenant_id,id,campaign_id,delivery_id,customer_id,event_type,provider_event_id,
                     attribution_type,source_type,source_id,payload_json,occurred_at,created_at)
                   VALUES (?,?,?,?,?,'ATTRIBUTION_REVERSED',?,?,'REFUND',?,'{}',?,?)
                   ON CONFLICT(tenant_id,provider_event_id) DO NOTHING`,
                )
                .bind(
                  tenantId,
                  `campaign-refund:${refundEntity.entityId}:${event.id}`,
                  event.campaign_id,
                  event.delivery_id,
                  customerId,
                  `refund:${refundEntity.entityId}:${event.id}`,
                  event.attribution_type ?? "UNKNOWN",
                  refundEntity.entityId,
                  stamp,
                  stamp,
                ),
            );
          }
        }
      }
      if (originalMetadata["customerValueType"] === "GIFT_CARD") {
        const giftCardId = stringValue(originalMetadata["giftCardId"]);
        const liabilityAccountId = stringValue(originalMetadata["debitAccountId"]);
        const receivableAccountId = stringValue(originalMetadata["receivableAccountId"]);
        const branchId = refundEntity.branchId ?? stringValue(refund["branchId"]);
        const businessDate = stringValue(originalMetadata["businessDate"]) ?? stamp.slice(0, 10);
        if (giftCardId && liabilityAccountId && receivableAccountId && branchId) {
          const ledgerId = `gift-refund:${refundEntity.entityId}`;
          const journalId = `gift-refund-journal:${refundEntity.entityId}`;
          statements.push(
            this.db
              .prepare(
                `INSERT INTO gift_card_ledger
                  (tenant_id,id,gift_card_id,branch_id,entry_type,amount_minor,currency,source_type,
                   source_id,source_entry_id,actor_id,business_date,reason,idempotency_key,
                   correlation_id,journal_entry_id,created_at)
                 VALUES (?,?,?,?,'REFUND',? ,?,'REFUND',?,?,?,?,
                   'Gift-card value restored after confirmed refund',?,?,?,?)
                 ON CONFLICT(tenant_id,idempotency_key) DO NOTHING`,
              )
              .bind(
                tenantId,
                ledgerId,
                giftCardId,
                branchId,
                refundAmountMinor,
                currency,
                refundEntity.entityId,
                `crm-value-ledger:${originalTransactionId}`,
                input.actor.id,
                businessDate,
                ledgerId,
                input.correlationId,
                journalId,
                stamp,
              ),
            this.db
              .prepare(
                `INSERT INTO journal_entries
                  (tenant_id,id,branch_id,source_type,source_id,business_date,status,description,
                   correlation_id,payload_json,created_at)
                 VALUES (?,?,?,?,?,?,'DRAFT','Gift-card refund restoration',?,'{}',?)`,
              )
              .bind(
                tenantId,
                journalId,
                branchId,
                "GIFT_CARD_REFUND",
                refundEntity.entityId,
                businessDate,
                input.correlationId,
                stamp,
              ),
            this.db
              .prepare(
                `INSERT INTO journal_lines
                  (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,currency,payload_json)
                 VALUES (?,?,?,?,?,0,?,'{}')`,
              )
              .bind(tenantId, journalId, 1, receivableAccountId, refundAmountMinor, currency),
            this.db
              .prepare(
                `INSERT INTO journal_lines
                  (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,currency,payload_json)
                 VALUES (?,?,?,?,0,?,?, '{}')`,
              )
              .bind(tenantId, journalId, 2, liabilityAccountId, refundAmountMinor, currency),
            this.db
              .prepare(
                "UPDATE journal_entries SET status='POSTED',posted_at=? WHERE tenant_id=? AND id=? AND status='DRAFT'",
              )
              .bind(stamp, tenantId, journalId),
            this.db
              .prepare(
                "UPDATE gift_cards SET status='ACTIVE',updated_at=? WHERE tenant_id=? AND id=?",
              )
              .bind(stamp, tenantId, giftCardId),
          );
        }
      }
    }
    return statements;
  }

  private async reservationDepositBridgeStatements(
    tenantId: string,
    nextEntities: PersistedEntity[],
    currentByKey: Map<string, AuthoritativeRow>,
    input: {
      actor: ServerActor;
      correlationId: string;
      action: string;
      idempotencyKey: string;
    },
    stamp: string,
  ) {
    if (input.action !== "applyReservationDeposit") return [];
    const applications = nextEntities.filter((entity) => {
      if (
        entity.entityType !== "payments:transactions" ||
        currentByKey.has(`${entity.entityType}:${entity.entityId}`)
      ) {
        return false;
      }
      const transaction = parseObject(entity.payloadJson);
      const metadata = isRecord(transaction["metadata"]) ? transaction["metadata"] : {};
      return (
        transaction["direction"] === "ADJUSTMENT" &&
        transaction["status"] === "CONFIRMED" &&
        Boolean(metadata["reservationDepositId"])
      );
    });
    if (applications.length !== 1) {
      throw new ServerOperationError(
        "INVALID_STATE_TRANSITION",
        409,
        "Deposit application did not produce exactly one adjustment transaction",
      );
    }
    const entity = applications[0]!;
    const transaction = parseObject(entity.payloadJson);
    const metadata = isRecord(transaction["metadata"]) ? transaction["metadata"] : {};
    const depositId = stringValue(metadata["reservationDepositId"]);
    const orderId = stringValue(metadata["orderId"]);
    const invoiceId = stringValue(transaction["merchantReference"]);
    const amountMinor = numberValue(transaction["amountMinor"]);
    const currency = stringValue(transaction["currency"]);
    const branchId = entity.branchId ?? stringValue(transaction["branchId"]);
    if (
      !depositId ||
      !orderId ||
      !invoiceId ||
      amountMinor === null ||
      !Number.isSafeInteger(amountMinor) ||
      amountMinor <= 0 ||
      !currency ||
      !branchId
    ) {
      throw new ServerOperationError("VALIDATION_FAILED", 400, "Deposit application is incomplete");
    }
    return [
      this.db
        .prepare(
          `INSERT INTO reservation_deposit_applications
            (tenant_id,id,branch_id,deposit_id,order_id,invoice_id,payment_transaction_id,
             amount_minor,currency,idempotency_key,applied_by,applied_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          tenantId,
          `deposit-application:${entity.entityId}`,
          branchId,
          depositId,
          orderId,
          invoiceId,
          entity.entityId,
          amountMinor,
          currency,
          input.idempotencyKey,
          input.actor.id,
          stamp,
        ),
      this.db
        .prepare(
          `UPDATE reservation_deposits SET status='APPLIED',updated_at=?
           WHERE tenant_id=? AND id=? AND status='CONFIRMED'`,
        )
        .bind(stamp, tenantId, depositId),
    ];
  }

  private async loadRowsByKey(
    tenantId: string,
    keys: Array<{ entityType: string; entityId: string }>,
  ) {
    const rows: AuthoritativeRow[] = [];
    for (let index = 0; index < keys.length; index += LOOKUP_CHUNK) {
      const chunk = keys.slice(index, index + LOOKUP_CHUNK);
      const result = await this.db
        .prepare(
          `SELECT ${ROW_COLUMNS}
           FROM authoritative_records
           WHERE tenant_id = ?
             AND (${chunk.map(() => "(entity_type = ? AND entity_id = ?)").join(" OR ")})`,
        )
        .bind(tenantId, ...chunk.flatMap((key) => [key.entityType, key.entityId]))
        .all<AuthoritativeRow>();
      rows.push(...(result.results ?? []));
    }
    return rows;
  }

  /**
   * Rows of one collection that hold an id inside their payload (a bill's order ids, a
   * payment's invoice id). The database narrows by the quoted id as text; the exact field is
   * checked here, so a row that merely mentions the id elsewhere is not returned.
   */
  private async loadRowsByLink(tenantId: string, links: Array<{ link: ReverseLink; id: string }>) {
    const rows: AuthoritativeRow[] = [];
    for (let index = 0; index < links.length; index += LOOKUP_CHUNK) {
      const chunk = links.slice(index, index + LOOKUP_CHUNK);
      const result = await this.db
        .prepare(
          `SELECT ${ROW_COLUMNS}
           FROM authoritative_records
           WHERE tenant_id = ?
             AND (${chunk
               .map(() => "(entity_type = ? AND payload_json LIKE ? ESCAPE '\\')")
               .join(" OR ")})`,
        )
        .bind(
          tenantId,
          ...chunk.flatMap((item) => [
            REVERSE_LINKS[item.link].entityType,
            `%${JSON.stringify(item.id).replace(/[\\%_]/g, "\\$&")}%`,
          ]),
        )
        .all<AuthoritativeRow>();
      for (const row of result.results ?? []) {
        const value = parseObject(row.payload_json);
        if (
          chunk.some(
            (item) =>
              REVERSE_LINKS[item.link].entityType === row.entity_type &&
              REVERSE_LINKS[item.link].matches(value, item.id),
          )
        )
          rows.push(row);
      }
    }
    return rows;
  }

  private async loadRows(tenantId: string) {
    const result = await this.db
      .prepare(
        `SELECT ${ROW_COLUMNS}
         FROM authoritative_records
         WHERE tenant_id = ? AND (entity_type LIKE 'state:%' OR entity_type LIKE 'payments:%')`,
      )
      .bind(tenantId)
      .all<AuthoritativeRow>();
    return result.results ?? [];
  }

  private async assertTenant(tenantId: string) {
    // A repository lives for one request, and a single read used to check the schema and
    // tenant up to three times, each a database round trip. Only a passing check is kept.
    if (this.verifiedTenants.has(tenantId)) return;
    // The schema is checked once per server instance (see schema-check-cache).
    await withCachedSchemaCheck(this.db, "at-least", () => this.migrate());
    const tenant = await this.db
      .prepare("SELECT id FROM tenants WHERE id = ? AND active = 1")
      .bind(tenantId)
      .first<{ id: string }>();
    if (!tenant) {
      throw new ServerOperationError("TENANT_SCOPE_VIOLATION", 403, "Tenant is not active");
    }
    this.verifiedTenants.add(tenantId);
  }

  private async readMutationCommit(tenantId: string, idempotencyKey: string) {
    await this.assertTenant(tenantId);
    const row = await this.db
      .prepare(
        // Older commits held a full snapshot. Read only bounded, new-format receipts.
        `SELECT request_hash, new_revision, actor_id, device_id,
                CASE WHEN length(response_json) <= ${MAX_RECEIPT_LENGTH} THEN response_json ELSE NULL END AS receipt
         FROM mutation_commits WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .bind(tenantId, idempotencyKey)
      .first<{
        request_hash: string;
        new_revision: number;
        actor_id: string;
        device_id: string | null;
        receipt: string | null;
      }>();
    if (!row) return null;
    const receipt = parseObject(row.receipt ?? "{}");
    return {
      requestHash: row.request_hash,
      revision: row.new_revision,
      actorId: row.actor_id,
      deviceId: row.device_id,
      orderId: stringValue(receipt["orderId"]),
    };
  }

  /**
   * The answer to a replayed idempotency key: the revision that commit produced, as before, and
   * the current state, which contains that commit because a key is only recorded by a batch
   * that landed. Keeping the commit's own revision means a later command built on the old
   * state (an offline batch, say) still meets a revision conflict. The state comes from the
   * request's snapshot when it is current, so a replay normally adds no history read, and it
   * needs no stable revision, so a busy tenant can't turn a committed retry into a conflict.
   */
  private async replayState(tenantId: string, commit: { revision: number; orderId?: string }) {
    const snapshot = await this.currentSnapshot(tenantId);
    return {
      state: reconstructState(tenantId, snapshot.rows),
      revision: commit.revision,
      orderId: commit.orderId,
    };
  }

  private async authoritativeMutationInput(
    state: TransactionState,
    input: TransactionMutationCommit,
  ) {
    const payload = structuredClone(input.payload) as Record<string, unknown>;
    const nested = isRecord(payload["input"]) ? payload["input"] : undefined;
    const draft = isRecord(payload["draft"]) ? payload["draft"] : undefined;
    const nestedInvoiceId = stringValue(nested?.["invoiceId"]);
    const nestedInvoice = nestedInvoiceId
      ? state.bills.find((candidate) => candidate.id === nestedInvoiceId)
      : undefined;
    const sourceRefund = ["approveRefund", "rejectRefund", "payOutRefund"].includes(input.action)
      ? state.refunds.find((row) => row.id === payload["refundId"])
      : undefined;
    const sourceReceiptId =
      input.action === "requestRefund"
        ? stringValue(nested?.["receiptId"])
        : sourceRefund?.receiptId;
    const sourceReceipt = sourceReceiptId
      ? state.receipts.find((row) => row.id === sourceReceiptId)
      : undefined;
    const requestedBranchId =
      sourceReceipt?.branchId ??
      sourceRefund?.branchId ??
      stringValue(nested?.["branchId"]) ??
      nestedInvoice?.branchId ??
      stringValue(draft?.["branchId"]) ??
      stringValue(payload["branchId"]) ??
      input.actor.branchId;
    const branch = await this.db
      .prepare(
        `SELECT timezone, business_day_cutoff_minutes FROM branches
         WHERE tenant_id = ? AND id = ? AND active = 1`,
      )
      .bind(input.actor.tenantId, requestedBranchId)
      .first<{ timezone: string; business_day_cutoff_minutes: number }>();
    if (!branch) {
      throw new ServerOperationError(
        "TENANT_SCOPE_VIOLATION",
        403,
        "Mutation branch is unavailable",
      );
    }
    const businessDate = authoritativeBusinessDate({
      // A replayed hybrid command belongs to the day it was taken on the till, not to the
      // day it reached the cloud (docs/hybrid/phase-4/EVENT_ORDERING.md).
      ...(input.replayContext ? { occurredAt: input.replayContext.clock } : {}),
      timezone: branch.timezone,
      cutoffMinutes: branch.business_day_cutoff_minutes,
    });
    const sourceOrder = state.orders.find((order) => order.id === payload["orderId"]);
    if (["upsertAndSendKitchen", "sendToKitchen", "amendKitchenOrder"].includes(input.action)) {
      const customerId = stringValue(draft?.["customerId"]) ?? sourceOrder?.customerId;
      if (customerId) {
        const customer = await this.db
          .prepare("SELECT status FROM customers WHERE tenant_id=? AND id=?")
          .bind(input.actor.tenantId, customerId)
          .first<{ status: string }>();
        if (!customer || customer.status === "BLOCKED")
          throw new ServerOperationError(
            "VALIDATION_FAILED",
            400,
            "Selected customer is unavailable.",
          );
      }
    }
    if (
      sourceOrder &&
      [
        "updateOrderDraft",
        "upsertOrderDraft",
        "upsertAndSendKitchen",
        "amendKitchenOrder",
        "commitGuestOrderReview",
      ].includes(input.action)
    ) {
      const sourceDate =
        sourceOrder.businessDate ??
        authoritativeBusinessDate({
          occurredAt: sourceOrder.createdAt,
          timezone: branch.timezone,
          cutoffMinutes: branch.business_day_cutoff_minutes,
        });
      if (
        state.paymentOperations?.dayCloses.some(
          (day) =>
            day.branchId === sourceOrder.branchId &&
            day.businessDate === sourceDate &&
            day.status === "CLOSED",
        )
      ) {
        throw new ServerOperationError(
          "INVALID_STATE_TRANSITION",
          409,
          "The order belongs to a closed business period; use the authorized correction workflow",
        );
      }
    }
    if (draft) draft["businessDate"] = businessDate;
    if (nested) nested["businessDate"] = businessDate;
    if (nested && ["prepareDayClose", "recordPeriodClose"].includes(input.action)) {
      nested["currency"] = getConfigurationRepository().getTenant(
        input.actor.tenantId,
      ).defaultCurrency;
    }
    if (
      nested &&
      ["prepareDayClose", "recordPeriodClose", "automaticPaymentMatching"].includes(input.action)
    ) {
      nested["businessDate"] = businessDate;
    }
    const locked = state.paymentOperations?.dayCloses.some(
      (day) =>
        day.branchId === requestedBranchId &&
        day.businessDate === businessDate &&
        day.status === "CLOSED",
    );
    if (locked && financiallyLockedActions.has(input.action)) {
      throw new ServerOperationError(
        "INVALID_STATE_TRANSITION",
        409,
        "The authoritative business date is closed; reopen it with permission and a reason",
      );
    }
    if (
      nested &&
      ["applyVoucherRedemption", "applyGiftCardRedemption", "applyLoyaltyReward"].includes(
        input.action,
      )
    ) {
      payload["input"] = await this.authoritativeCustomerValueInput({
        state,
        input,
        requested: nested,
        branchId: requestedBranchId,
        businessDate,
      });
    }
    if (nested && input.action === "applyReservationDeposit") {
      payload["input"] = await this.authoritativeReservationDepositInput({
        state,
        input,
        requested: nested,
        branchId: requestedBranchId,
        businessDate,
      });
    }
    if (input.action === "applyConfiguredPayment") {
      return this.authoritativeConfiguredPaymentInput({
        state,
        input,
        requested: payload,
        branchId: requestedBranchId,
      });
    }
    const guestVoucher = isRecord(payload["voucher"]) ? payload["voucher"] : undefined;
    if (input.action === "createGuestOrder" && draft && guestVoucher) {
      payload["customerValueInput"] = await this.authoritativeGuestVoucherInput({
        input,
        draft,
        requested: guestVoucher,
        branchId: requestedBranchId,
        businessDate,
      });
    }
    return payload;
  }

  private fxPaymentBridgeStatements(
    tenantId: string,
    nextEntities: PersistedEntity[],
    currentByKey: Map<string, AuthoritativeRow>,
    stamp: string,
  ) {
    const statements: D1PreparedStatement[] = [];
    for (const entity of nextEntities) {
      const key = `${entity.entityType}:${entity.entityId}`;
      if (entity.entityType === "payments:transactions" && !currentByKey.has(key)) {
        const transaction = parseObject(entity.payloadJson);
        const evidence = isRecord(transaction["currencyEvidence"])
          ? transaction["currencyEvidence"]
          : null;
        if (evidence && transaction["direction"] === "COLLECTION") {
          statements.push(
            this.db
              .prepare(
                `INSERT INTO payment_currency_snapshots
                  (tenant_id,payment_transaction_id,quote_id,branch_id,invoice_id,base_currency,
                   base_amount_minor,tender_currency,tender_amount_minor,cash_tendered_minor,
                   change_given_minor,change_currency,rate_numerator,rate_denominator,rate_source_id,
                   rate_timestamp,rounding_adjustment_minor,refund_rate_policy,created_at)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              )
              .bind(
                tenantId,
                entity.entityId,
                stringValue(evidence["quoteId"]),
                stringValue(transaction["branchId"]),
                stringValue(evidence["invoiceId"]),
                stringValue(evidence["baseCurrency"]),
                numberValue(evidence["baseAmountMinor"]),
                stringValue(evidence["tenderCurrency"]),
                numberValue(evidence["tenderAmountMinor"]),
                numberValue(evidence["cashTenderedMinor"]),
                numberValue(evidence["changeGivenMinor"]),
                stringValue(evidence["changeCurrency"]),
                numberValue(evidence["rateNumerator"]),
                numberValue(evidence["rateDenominator"]),
                stringValue(evidence["rateSourceId"]),
                stringValue(evidence["rateTimestamp"]),
                numberValue(evidence["roundingAdjustmentMinor"]) ?? 0,
                stringValue(evidence["refundRatePolicy"]) ?? "ORIGINAL_RATE",
                stringValue(transaction["createdAt"]) ?? stamp,
              ),
          );
        }
      }
      if (entity.entityType !== "payments:drawerSessions") continue;
      const drawer = parseObject(entity.payloadJson);
      if (!currentByKey.has(key)) {
        statements.push(
          this.db
            .prepare(
              `INSERT INTO cash_drawer_sessions
                (tenant_id,id,branch_id,device_id,employee_id,status,opening_float_minor,
                 expected_cash_minor,counted_cash_minor,variance_minor,version,payload_json,
                 opened_at,closed_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?)
               ON CONFLICT(tenant_id,id) DO NOTHING`,
            )
            .bind(
              tenantId,
              entity.entityId,
              stringValue(drawer["branchId"]),
              stringValue(drawer["deviceId"]) ?? null,
              stringValue(drawer["employeeId"]),
              "OPEN",
              numberValue(drawer["openingFloatMinor"]) ?? 0,
              numberValue(drawer["expectedCashMinor"]) ?? 0,
              null,
              null,
              entity.payloadJson,
              stringValue(drawer["openedAt"]) ?? stamp,
              null,
            ),
        );
      }
      const balances = isRecord(drawer["currencyBalances"]) ? drawer["currencyBalances"] : {};
      for (const [currency, rawBalance] of Object.entries(balances)) {
        if (!isRecord(rawBalance)) continue;
        statements.push(
          this.db
            .prepare(
              `INSERT INTO cash_drawer_currency_counts
                (tenant_id,drawer_session_id,currency_code,opening_float_minor,expected_cash_minor,
                 counted_cash_minor,variance_minor,status,updated_at)
               VALUES (?,?,?,?,?,?,?,?,?)
               ON CONFLICT(tenant_id,drawer_session_id,currency_code) DO UPDATE SET
                 opening_float_minor=excluded.opening_float_minor,
                 expected_cash_minor=excluded.expected_cash_minor,
                 counted_cash_minor=excluded.counted_cash_minor,
                 variance_minor=excluded.variance_minor,status=excluded.status,
                 updated_at=excluded.updated_at`,
            )
            .bind(
              tenantId,
              entity.entityId,
              currency,
              numberValue(rawBalance["openingFloatMinor"]) ?? 0,
              numberValue(rawBalance["expectedCashMinor"]) ?? 0,
              numberValue(rawBalance["countedCashMinor"]),
              numberValue(rawBalance["varianceMinor"]),
              stringValue(drawer["status"]) ?? "OPEN",
              stamp,
            ),
        );
      }
    }
    return statements;
  }

  private async authoritativeConfiguredPaymentInput(input: {
    state: TransactionState;
    input: TransactionMutationCommit;
    requested: Record<string, unknown>;
    branchId: string;
  }) {
    const quoteId = stringValue(input.requested["fxQuoteId"]);
    const clientTenderCurrency = stringValue(input.requested["tenderCurrency"]);
    if (!quoteId) {
      if (clientTenderCurrency) {
        throw new ServerOperationError(
          "VALIDATION_FAILED",
          400,
          "Foreign tender requires a server-issued FX quote",
        );
      }
      return input.requested;
    }
    const quote = await this.db
      .prepare(
        `SELECT q.*,a.change_policy,a.cash_eligible,a.digital_payment_eligible
         FROM fx_payment_quotes q JOIN tenant_accepted_currencies a
           ON a.tenant_id=q.tenant_id AND a.currency_code=q.tender_currency
         WHERE q.tenant_id=? AND q.id=? AND q.branch_id=?`,
      )
      .bind(input.input.actor.tenantId, quoteId, input.branchId)
      .first<Record<string, unknown>>();
    if (!quote) {
      throw new ServerOperationError("VALIDATION_FAILED", 404, "FX payment quote was not found");
    }
    const stamp = new Date().toISOString();
    if (stringValue(quote["status"]) !== "ACTIVE" || stringValue(quote["expires_at"])! <= stamp) {
      throw new ServerOperationError(
        "INVALID_STATE_TRANSITION",
        409,
        "FX payment quote expired or was already consumed; request a new quote",
      );
    }
    const invoiceId = stringValue(input.requested["invoiceId"]);
    const paymentMethodId = stringValue(input.requested["paymentMethodId"]);
    if (
      !invoiceId ||
      invoiceId !== stringValue(quote["invoice_id"]) ||
      !paymentMethodId ||
      paymentMethodId !== stringValue(quote["payment_method_id"])
    ) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        409,
        "FX quote does not belong to this invoice and payment method",
      );
    }
    const invoice = input.state.bills.find(
      (candidate) =>
        candidate.id === invoiceId &&
        candidate.branchId === input.branchId &&
        !["VOID", "MERGED"].includes(candidate.status),
    );
    if (!invoice) {
      throw new ServerOperationError("VALIDATION_FAILED", 404, "Invoice was not found");
    }
    const method = getConfigurationRepository()
      .listPaymentMethods(input.input.actor.tenantId, false)
      .find((candidate) => candidate.id === paymentMethodId && candidate.enabled);
    if (!method)
      throw new ServerOperationError("VALIDATION_FAILED", 409, "Payment method is unavailable");
    const baseAmountMinor = numberValue(quote["base_amount_minor"]);
    const tenderAmountMinor = numberValue(quote["tender_amount_minor"]);
    const baseCurrency = stringValue(quote["base_currency"]);
    const tenderCurrency = stringValue(quote["tender_currency"]);
    const rateNumerator = numberValue(quote["rate_numerator"]);
    const rateDenominator = numberValue(quote["rate_denominator"]);
    if (
      baseAmountMinor === null ||
      tenderAmountMinor === null ||
      !baseCurrency ||
      !tenderCurrency ||
      rateNumerator === null ||
      rateDenominator === null
    ) {
      throw new ServerOperationError("VALIDATION_FAILED", 409, "FX quote evidence is incomplete");
    }
    const configuredCurrency = getConfigurationRepository().getTenant(
      input.input.actor.tenantId,
    ).defaultCurrency;
    if (baseCurrency !== configuredCurrency) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        409,
        "FX quote base currency is no longer valid",
      );
    }
    const requestedAmount = numberValue(input.requested["amountMinor"]);
    if (requestedAmount !== null && requestedAmount !== baseAmountMinor) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        409,
        "Payment amount does not match the FX quote",
      );
    }
    const requestedTendered = numberValue(input.requested["tenderedAmountMinor"]);
    const cashTenderedMinor = requestedTendered ?? tenderAmountMinor;
    if (!Number.isSafeInteger(cashTenderedMinor) || cashTenderedMinor < tenderAmountMinor) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "Tendered amount is below the quoted amount",
      );
    }
    const changePolicy = stringValue(quote["change_policy"]) ?? "NO_CHANGE";
    const excessTenderMinor = cashTenderedMinor - tenderAmountMinor;
    if (method.category !== "CASH" && cashTenderedMinor !== tenderAmountMinor) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "Non-cash payment must match the FX quote exactly",
      );
    }
    if (method.category === "CASH" && !quote["cash_eligible"]) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        409,
        "Cash is not enabled for this tender currency",
      );
    }
    if (method.category !== "CASH" && !quote["digital_payment_eligible"]) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        409,
        "Digital payment is not enabled for this tender currency",
      );
    }
    if (changePolicy === "NO_CHANGE" && excessTenderMinor !== 0) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        409,
        "This currency requires exact tender",
      );
    }
    let changeGivenMinor = excessTenderMinor;
    let changeCurrency = tenderCurrency;
    if (changePolicy === "BASE_CURRENCY" && excessTenderMinor > 0) {
      const baseDigits = numberValue(quote["base_minor_digits"]);
      const tenderDigits = numberValue(quote["tender_minor_digits"]);
      if (baseDigits === null || tenderDigits === null) {
        throw new ServerOperationError(
          "VALIDATION_FAILED",
          409,
          "FX quote precision is incomplete",
        );
      }
      changeGivenMinor = convertTenderUsingQuote({
        tenderAmountMinor: excessTenderMinor,
        baseMinorDigits: baseDigits,
        tenderMinorDigits: tenderDigits,
        rateNumerator,
        rateDenominator,
      });
      changeCurrency = baseCurrency;
    }
    return {
      ...input.requested,
      amountMinor: baseAmountMinor,
      cashTenderedMinor: baseAmountMinor,
      tenderedAmountMinor: cashTenderedMinor,
      tenderCurrency,
      currencyEvidence: {
        quoteId,
        invoiceId,
        baseCurrency,
        baseAmountMinor,
        tenderCurrency,
        tenderAmountMinor,
        cashTenderedMinor,
        changeGivenMinor,
        changeCurrency,
        rateNumerator,
        rateDenominator,
        rateSourceId: stringValue(quote["rate_source_id"]) ?? "",
        rateTimestamp: stringValue(quote["rate_timestamp"]) ?? "",
        convertedBaseAmountMinor:
          numberValue(quote["converted_base_amount_minor"]) ?? baseAmountMinor,
        roundingAdjustmentMinor: numberValue(quote["rounding_adjustment_minor"]) ?? 0,
        refundRatePolicy: "ORIGINAL_RATE",
      },
    };
  }

  private async authoritativeReservationDepositInput(input: {
    state: TransactionState;
    input: TransactionMutationCommit;
    requested: Record<string, unknown>;
    branchId: string;
    businessDate: string;
  }) {
    const depositId = stringValue(input.requested["depositId"]);
    const orderId = stringValue(input.requested["orderId"]);
    if (!depositId || !orderId) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "depositId and orderId are required",
      );
    }
    const deposit = await this.db
      .prepare(
        `SELECT d.id,d.branch_id,d.amount_minor,d.currency,d.liability_account_id,
                d.payment_method_id,d.payment_transaction_id,d.status,r.status AS reservation_status,
                ts.id AS table_session_id
         FROM reservation_deposits d JOIN reservations r
           ON r.tenant_id=d.tenant_id AND r.id=d.reservation_id
         LEFT JOIN guest_table_sessions ts ON ts.tenant_id=r.tenant_id
           AND ts.reservation_id=r.id AND ts.status IN ('OPEN','ORDERING','CHECK_REQUESTED','PAYMENT_PENDING')
         WHERE d.tenant_id=? AND d.id=? AND d.branch_id=?`,
      )
      .bind(input.input.actor.tenantId, depositId, input.branchId)
      .first<Record<string, unknown>>();
    if (
      !deposit ||
      deposit["status"] !== "CONFIRMED" ||
      !["SEATED", "COMPLETED"].includes(String(deposit["reservation_status"] ?? ""))
    ) {
      throw new ServerOperationError(
        "INVALID_STATE_TRANSITION",
        409,
        "A confirmed deposit for a seated reservation is required",
      );
    }
    const order = input.state.orders.find(
      (candidate) =>
        candidate.id === orderId &&
        candidate.branchId === input.branchId &&
        candidate.status !== "CANCELLED",
    );
    const invoice = input.state.bills.find(
      (candidate) =>
        candidate.orderIds.includes(orderId) &&
        candidate.branchId === input.branchId &&
        candidate.paymentStatus !== "PAID",
    );
    if (
      !order ||
      !invoice ||
      !deposit["table_session_id"] ||
      order.guestContext?.tableSessionId !== String(deposit["table_session_id"])
    ) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        404,
        "Reservation order bill was not found",
      );
    }
    const amountMinor = numberValue(deposit["amount_minor"]);
    const currency = stringValue(deposit["currency"]);
    const transactionId = stringValue(deposit["payment_transaction_id"]);
    const liabilityAccountId = stringValue(deposit["liability_account_id"]);
    const paymentMethodId = stringValue(deposit["payment_method_id"]);
    if (
      amountMinor === null ||
      !Number.isSafeInteger(amountMinor) ||
      amountMinor <= 0 ||
      !currency ||
      !transactionId ||
      !liabilityAccountId ||
      !paymentMethodId
    ) {
      throw new ServerOperationError("VALIDATION_FAILED", 400, "Confirmed deposit is incomplete");
    }
    const tenant = getConfigurationRepository().getTenant(input.input.actor.tenantId);
    const dueMinor = parseMajorAmount(invoice.total - invoice.paid, tenant.defaultCurrency);
    if (currency !== tenant.defaultCurrency || amountMinor > dueMinor) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        409,
        "Deposit currency or amount does not match the final bill",
      );
    }
    return {
      tenantId: input.input.actor.tenantId,
      branchId: input.branchId,
      invoiceId: invoice.id,
      orderId,
      paymentMethodId,
      originalTransactionId: transactionId,
      depositId,
      amountMinor,
      currency,
      liabilityAccountId,
      businessDate: input.businessDate,
      actor: input.input.actor.name,
      authoritative: true as const,
    };
  }

  private async authoritativeGuestVoucherInput(input: {
    input: TransactionMutationCommit;
    draft: Record<string, unknown>;
    requested: Record<string, unknown>;
    branchId: string;
    businessDate: string;
  }) {
    const code = stringValue(input.requested["code"]);
    if (!code) throw new ServerOperationError("VALIDATION_FAILED", 400, "Voucher code is required");
    const tenant = getConfigurationRepository().getTenant(input.input.actor.tenantId);
    const method = getConfigurationRepository()
      .listPaymentMethods(input.input.actor.tenantId, false)
      .find(
        (candidate) =>
          candidate.enabled &&
          candidate.category === "VOUCHER" &&
          candidate.metadata["valueType"] === "PROMOTION",
      );
    const debitAccountId = method ? stringValue(method.metadata["promotionAccountId"]) : undefined;
    if (!method?.receivableAccountId || !debitAccountId) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "Configured voucher payment and accounting mapping are unavailable",
      );
    }
    const draftLines = Array.isArray(input.draft["lines"])
      ? input.draft["lines"].filter(isRecord)
      : [];
    const lineItems = draftLines.map((line) => {
      const quantity = numberValue(line["quantity"]);
      const unitPrice = numberValue(line["unitPrice"]);
      if (
        quantity === null ||
        unitPrice === null ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0 ||
        unitPrice < 0
      ) {
        throw new ServerOperationError("VALIDATION_FAILED", 400, "Guest order line is invalid");
      }
      const itemId = stringValue(line["productId"]);
      return {
        ...(itemId ? { itemId } : {}),
        categoryCode: stringValue(line["category"]) ?? "UNSPECIFIED",
        subtotalMinor: parseMajorAmount(unitPrice * quantity, tenant.defaultCurrency),
      };
    });
    const subtotalMinor = lineItems.reduce((sum, line) => sum + line.subtotalMinor, 0);
    const channel = stringValue(input.draft["channel"]);
    if (!channel || subtotalMinor <= 0) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "Guest order cannot use this voucher",
      );
    }
    const customerId = stringValue(input.draft["customerId"]);
    const validation = await new LoyaltyValueService(this.db, input.input.actor).validateVoucher({
      code,
      ...(customerId ? { customerId } : {}),
      branchId: input.branchId,
      channel,
      subtotalMinor,
      lineItems,
      currency: tenant.defaultCurrency,
    });
    if (validation.discountMinor <= 0) {
      throw new ServerOperationError("VALIDATION_FAILED", 400, "Voucher has no financial value");
    }
    return {
      tenantId: input.input.actor.tenantId,
      branchId: input.branchId,
      paymentMethodId: method.id,
      amountMinor: validation.discountMinor,
      currency: tenant.defaultCurrency,
      valueType: "VOUCHER" as const,
      valueId: validation.voucherDefinitionId,
      publicReference: "VOUCHER APPLIED",
      debitAccountId,
      businessDate: input.businessDate,
      actor: input.input.actor.name,
      authoritative: true as const,
      metadata: {
        crmIdempotencyKey: `createGuestOrder:${input.input.idempotencyKey}`,
        voucherDefinitionId: validation.voucherDefinitionId,
        voucherIssueId: validation.voucherIssueId ?? null,
        customerId: customerId ?? null,
        channel,
        businessDate: input.businessDate,
      },
    };
  }

  private async authoritativeCustomerValueInput(input: {
    state: TransactionState;
    input: TransactionMutationCommit;
    requested: Record<string, unknown>;
    branchId: string;
    businessDate: string;
  }) {
    const invoiceId = stringValue(input.requested["invoiceId"]);
    const paymentMethodId = stringValue(input.requested["paymentMethodId"]);
    if (!invoiceId || !paymentMethodId) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "invoiceId and paymentMethodId are required",
      );
    }
    const invoice = input.state.bills.find(
      (candidate) =>
        candidate.id === invoiceId &&
        (candidate.tenantId ?? input.input.actor.tenantId) === input.input.actor.tenantId,
    );
    if (!invoice) throw new ServerOperationError("VALIDATION_FAILED", 404, "Invoice was not found");
    if ((invoice.branchId ?? input.branchId) !== input.branchId) {
      throw new ServerOperationError(
        "TENANT_SCOPE_VIOLATION",
        403,
        "Invoice branch does not match",
      );
    }
    const orderId = invoice.orderIds[0];
    const order = input.state.orders.find((candidate) => candidate.id === orderId);
    if (!order || order.status === "CANCELLED") {
      throw new ServerOperationError("INVALID_STATE_TRANSITION", 409, "Order is not redeemable");
    }
    const tenant = getConfigurationRepository().getTenant(input.input.actor.tenantId);
    const method = getConfigurationRepository()
      .listPaymentMethods(input.input.actor.tenantId, false)
      .find((candidate) => candidate.id === paymentMethodId && candidate.enabled);
    if (!method?.receivableAccountId) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "Configured customer-value payment method is unavailable",
      );
    }
    const dueMinor = parseMajorAmount(invoice.total - invoice.paid, tenant.defaultCurrency);
    if (dueMinor <= 0) {
      throw new ServerOperationError("INVALID_STATE_TRANSITION", 409, "Invoice has no balance due");
    }
    const base = {
      tenantId: input.input.actor.tenantId,
      branchId: input.branchId,
      invoiceId,
      paymentMethodId,
      currency: tenant.defaultCurrency,
      businessDate: input.businessDate,
      actor: input.input.actor.name,
      authoritative: true as const,
    };
    const idempotencyKey = `${input.input.action}:${input.input.idempotencyKey}`;

    if (input.input.action === "applyGiftCardRedemption") {
      if (method.category !== "VOUCHER" || method.metadata["valueType"] !== "GIFT_CARD") {
        throw new ServerOperationError(
          "VALIDATION_FAILED",
          400,
          "Gift-card payment mapping is invalid",
        );
      }
      const token = stringValue(input.requested["token"]);
      const requestedAmount = numberValue(input.requested["amountMinor"]);
      if (
        !token ||
        requestedAmount === null ||
        !Number.isSafeInteger(requestedAmount) ||
        requestedAmount <= 0
      ) {
        throw new ServerOperationError(
          "VALIDATION_FAILED",
          400,
          "A valid gift-card token and amount are required",
        );
      }
      const tokenHash = await sha256(token.trim());
      const card = await this.db
        .prepare(
          `SELECT g.id,g.token_last_four,g.status,g.currency,g.expires_at,g.liability_account_id,
                  COALESCE(SUM(l.amount_minor),0) AS balance_minor
           FROM gift_cards g LEFT JOIN gift_card_ledger l
             ON l.tenant_id=g.tenant_id AND l.gift_card_id=g.id
           WHERE g.tenant_id=? AND g.token_hash=? GROUP BY g.id`,
        )
        .bind(input.input.actor.tenantId, tokenHash)
        .first<{
          id: string;
          token_last_four: string;
          status: string;
          currency: string;
          expires_at: string | null;
          liability_account_id: string;
          balance_minor: number;
        }>();
      if (
        !card ||
        card.status !== "ACTIVE" ||
        (card.expires_at && card.expires_at <= new Date().toISOString())
      ) {
        throw new ServerOperationError("INVALID_STATE_TRANSITION", 409, "Gift card is unavailable");
      }
      if (card.currency !== tenant.defaultCurrency) {
        throw new ServerOperationError(
          "VALIDATION_FAILED",
          400,
          "Gift-card currency does not match invoice",
        );
      }
      const amountMinor = Math.min(requestedAmount, dueMinor);
      if (card.balance_minor < amountMinor) {
        throw new ServerOperationError("CONFLICT", 409, "Gift-card balance is insufficient");
      }
      return {
        ...base,
        amountMinor,
        valueType: "GIFT_CARD" as const,
        valueId: card.id,
        publicReference: `GIFT ****${card.token_last_four}`,
        debitAccountId: card.liability_account_id,
        metadata: {
          crmIdempotencyKey: idempotencyKey,
          giftCardId: card.id,
          customerId: invoice.customerId ?? null,
          orderId,
          businessDate: input.businessDate,
        },
      };
    }

    if (input.input.action === "applyVoucherRedemption") {
      if (method.category !== "VOUCHER" || method.metadata["valueType"] !== "PROMOTION") {
        throw new ServerOperationError(
          "VALIDATION_FAILED",
          400,
          "Voucher payment mapping is invalid",
        );
      }
      const code = stringValue(input.requested["code"]);
      if (!code)
        throw new ServerOperationError("VALIDATION_FAILED", 400, "Voucher code is required");
      const lineItems = order.lines.map((line) => ({
        ...(line.productId ? { itemId: line.productId } : {}),
        categoryCode: line.category,
        subtotalMinor: parseMajorAmount(line.unitPrice * line.quantity, tenant.defaultCurrency),
      }));
      const validation = await new LoyaltyValueService(this.db, input.input.actor).validateVoucher({
        code,
        ...(invoice.customerId ? { customerId: invoice.customerId } : {}),
        branchId: input.branchId,
        channel: order.channel,
        subtotalMinor: dueMinor,
        lineItems,
        currency: tenant.defaultCurrency,
      });
      if (validation.discountMinor <= 0) {
        throw new ServerOperationError(
          "VALIDATION_FAILED",
          400,
          "Voucher has no financial value for this order",
        );
      }
      const debitAccountId = stringValue(method.metadata["promotionAccountId"]);
      if (!debitAccountId) {
        throw new ServerOperationError(
          "VALIDATION_FAILED",
          400,
          "Voucher accounting mapping is missing",
        );
      }
      return {
        ...base,
        amountMinor: Math.min(validation.discountMinor, dueMinor),
        valueType: "VOUCHER" as const,
        valueId: validation.voucherDefinitionId,
        publicReference: "VOUCHER APPLIED",
        debitAccountId,
        metadata: {
          crmIdempotencyKey: idempotencyKey,
          voucherDefinitionId: validation.voucherDefinitionId,
          voucherIssueId: validation.voucherIssueId ?? null,
          customerId: invoice.customerId ?? null,
          orderId,
          channel: order.channel,
          businessDate: input.businessDate,
        },
      };
    }

    if (method.category !== "LOYALTY") {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "Loyalty payment mapping is invalid",
      );
    }
    if (!invoice.customerId) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "A linked customer is required for loyalty redemption",
      );
    }
    const rewardId = stringValue(input.requested["rewardId"]);
    if (!rewardId) throw new ServerOperationError("VALIDATION_FAILED", 400, "Reward is required");
    const reward = await this.db
      .prepare(
        `SELECT r.id,r.program_id,r.name,r.reward_type,r.points_cost,r.value_minor,
                r.percentage_basis_points,r.item_id,r.category_code,r.minimum_tier_id,
                p.scope_type,p.brand_id,p.branch_id,p.eligible_branches_json,
                p.eligible_channels_json,p.redemption_rules_json,
                lm.tier_id,ct.rank AS current_rank,mt.rank AS minimum_rank,
                COALESCE((SELECT SUM(points) FROM loyalty_ledger l WHERE l.tenant_id=r.tenant_id
                  AND l.customer_id=? AND l.program_id=r.program_id),0) AS balance
         FROM loyalty_rewards r JOIN loyalty_programs p
           ON p.tenant_id=r.tenant_id AND p.id=r.program_id
         LEFT JOIN customer_loyalty_memberships lm ON lm.tenant_id=r.tenant_id
           AND lm.program_id=r.program_id AND lm.customer_id=? AND lm.status='ACTIVE'
         LEFT JOIN loyalty_tiers ct ON ct.tenant_id=lm.tenant_id AND ct.id=lm.tier_id
         LEFT JOIN loyalty_tiers mt ON mt.tenant_id=r.tenant_id AND mt.id=r.minimum_tier_id
         WHERE r.tenant_id=? AND r.id=? AND r.active=1 AND p.status='ACTIVE'
           AND r.valid_from<=? AND (r.valid_to IS NULL OR r.valid_to>?)`,
      )
      .bind(
        invoice.customerId,
        invoice.customerId,
        input.input.actor.tenantId,
        rewardId,
        new Date().toISOString(),
        new Date().toISOString(),
      )
      .first<Record<string, unknown>>();
    if (!reward || Number(reward["balance"] ?? 0) < Number(reward["points_cost"] ?? 0)) {
      throw new ServerOperationError(
        "CONFLICT",
        409,
        "Reward is unavailable or points are insufficient",
      );
    }
    const eligibleBranches = stringArray(String(reward["eligible_branches_json"] ?? "[]"));
    const eligibleChannels = stringArray(String(reward["eligible_channels_json"] ?? "[]"));
    const rewardBranch = await this.db
      .prepare("SELECT brand_id FROM branches WHERE tenant_id=? AND id=?")
      .bind(input.input.actor.tenantId, input.branchId)
      .first<{ brand_id: string | null }>();
    if (
      (eligibleBranches.length && !eligibleBranches.includes(input.branchId)) ||
      (eligibleChannels.length && !eligibleChannels.includes(order.channel)) ||
      (reward["scope_type"] === "BRANCH" && reward["branch_id"] !== input.branchId) ||
      (reward["scope_type"] === "BRAND" && reward["brand_id"] !== rewardBranch?.brand_id) ||
      (reward["minimum_tier_id"] &&
        Number(reward["current_rank"] ?? -1) < Number(reward["minimum_rank"] ?? 0))
    ) {
      throw new ServerOperationError(
        "CONFLICT",
        409,
        "Reward eligibility requirements are not met",
      );
    }
    const rewardType = String(reward["reward_type"]);
    let rewardMinor = 0;
    if (rewardType === "FIXED_DISCOUNT") rewardMinor = Number(reward["value_minor"] ?? 0);
    if (rewardType === "PERCENTAGE_DISCOUNT") {
      rewardMinor = Math.floor(
        (dueMinor * Number(reward["percentage_basis_points"] ?? 0)) / 10_000,
      );
    }
    if (rewardType === "FREE_ITEM") {
      const matching = order.lines.filter((line) => line.productId === reward["item_id"]);
      rewardMinor = matching.length
        ? Math.min(
            ...matching.map((line) => parseMajorAmount(line.unitPrice, tenant.defaultCurrency)),
          )
        : 0;
    }
    if (rewardType === "FREE_CATEGORY_ITEM") {
      const matching = order.lines.filter((line) => line.category === reward["category_code"]);
      rewardMinor = matching.length
        ? Math.min(
            ...matching.map((line) => parseMajorAmount(line.unitPrice, tenant.defaultCurrency)),
          )
        : 0;
    }
    if (!Number.isSafeInteger(rewardMinor) || rewardMinor <= 0) {
      throw new ServerOperationError("VALIDATION_FAILED", 400, "Reward is not a checkout discount");
    }
    const redemptionRules = parseObject(String(reward["redemption_rules_json"] ?? "{}"));
    const debitAccountId =
      stringValue(redemptionRules["redemptionAccountId"]) ??
      stringValue(method.metadata["promotionAccountId"]);
    if (!debitAccountId) {
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "Loyalty accounting mapping is missing",
      );
    }
    return {
      ...base,
      amountMinor: Math.min(rewardMinor, dueMinor),
      valueType: "LOYALTY" as const,
      valueId: rewardId,
      publicReference: "LOYALTY REWARD",
      debitAccountId,
      metadata: {
        crmIdempotencyKey: idempotencyKey,
        customerId: invoice.customerId,
        programId: String(reward["program_id"]),
        rewardId,
        points: Number(reward["points_cost"]),
        orderId,
        channel: order.channel,
        businessDate: input.businessDate,
      },
    };
  }
}

function flattenState(state: TransactionState): PersistedEntity[] {
  const now = new Date().toISOString();
  const entities: PersistedEntity[] = [
    {
      entityType: ROOT_ENTITY,
      entityId: "root",
      payloadJson: JSON.stringify({
        schemaVersion: state.schemaVersion ?? 3,
        tenantId: state.tenantId,
        paymentSchemaVersion: state.paymentOperations?.schemaVersion ?? 1,
      }),
      createdAt: now,
      updatedAt: now,
    },
  ];
  for (const key of transactionCollections) {
    for (const value of state[key] as Array<Record<string, unknown>>) {
      entities.push(entityFromRecord(`state:${key}`, value, now));
    }
  }
  const paymentOperations = state.paymentOperations ?? emptyPaymentOperationsState();
  for (const key of paymentCollections) {
    for (const value of (paymentOperations[key] ?? []) as Array<Record<string, unknown>>) {
      entities.push(entityFromRecord(`payments:${key}`, value, now));
    }
  }
  return entities;
}

function entityFromRecord(
  entityType: string,
  value: Record<string, unknown>,
  fallbackTime: string,
) {
  const entityId = String(value["id"] ?? "");
  if (!entityId)
    throw new ServerOperationError("VALIDATION_FAILED", 400, `${entityType} has no id`);
  const branchId = stringValue(value["branchId"]);
  const businessDate = stringValue(value["businessDate"]);
  const status = stringValue(value["status"]);
  const createdAt =
    stringValue(value["createdAt"]) ??
    stringValue(value["occurredAt"]) ??
    stringValue(value["time"]) ??
    fallbackTime;
  const updatedAt = stringValue(value["updatedAt"]) ?? createdAt;
  return {
    entityType,
    entityId,
    ...(branchId ? { branchId } : {}),
    ...(businessDate ? { businessDate } : {}),
    ...(status ? { status } : {}),
    payloadJson: JSON.stringify(value),
    createdAt,
    updatedAt,
  };
}

/**
 * The records a commit changes, for screens that hold the revision before it, with the ones needed
 * to read them on their own: loading a payment, a ledger entry, a settlement line or a drawer
 * looks at its related records. Undefined (a full copy is sent) when the list would be long, or
 * when closing settings change, because those decide what is shown of every drawer.
 */
function changedKeys(
  nextEntities: PersistedEntity[],
  currentByKey: Map<string, AuthoritativeRow>,
  currentDomainRows: AuthoritativeRow[],
): RecordKeys | undefined {
  const keys = new Map<string, Set<string>>();
  const add = (entityType: string, entityId: string) => {
    if (entityType === ROOT_ENTITY) return;
    const ids = keys.get(entityType) ?? new Set<string>();
    ids.add(entityId);
    keys.set(entityType, ids);
  };
  const changedEntities = new Map<string, PersistedEntity[]>();
  const nextKeys = new Set<string>();
  for (const entity of nextEntities) {
    const key = `${entity.entityType}:${entity.entityId}`;
    nextKeys.add(key);
    if (currentByKey.get(key)?.payload_json === entity.payloadJson) continue;
    add(entity.entityType, entity.entityId);
    const list = changedEntities.get(entity.entityType);
    if (list) list.push(entity);
    else changedEntities.set(entity.entityType, [entity]);
  }
  for (const row of currentDomainRows) {
    if (nextKeys.has(`${row.entity_type}:${row.entity_id}`)) continue;
    // An allocation taken away changes what is left of its ledger entry.
    if (row.entity_type === "payments:allocations") return undefined;
    add(row.entity_type, row.entity_id);
  }
  if (keys.has("payments:closingPolicies")) return undefined;

  const field = (entity: PersistedEntity, name: string) =>
    stringValue(parseObject(entity.payloadJson)[name]);
  for (const allocation of changedEntities.get("payments:allocations") ?? []) {
    const transaction = field(allocation, "paymentTransactionId");
    if (transaction) add("payments:transactions", transaction);
  }
  for (const line of changedEntities.get("payments:settlementLines") ?? []) {
    const batch = field(line, "settlementBatchId");
    if (batch) add("payments:settlementBatches", batch);
  }
  if (keys.has("payments:drawerSessions"))
    for (const entity of nextEntities)
      if (entity.entityType === "payments:closingPolicies") add(entity.entityType, entity.entityId);
  const mentioning = (entityType: string, ids: Iterable<string>) => {
    const mentions = [...ids].map((id) => JSON.stringify(id));
    if (mentions.length)
      for (const entity of nextEntities)
        if (
          entity.entityType === entityType &&
          mentions.some((mention) => entity.payloadJson.includes(mention))
        )
          add(entityType, entity.entityId);
  };
  mentioning("payments:transactions", keys.get("state:payments") ?? []);
  mentioning("payments:allocations", keys.get("payments:transactions") ?? []);

  const result = Object.fromEntries([...keys].map(([type, ids]) => [type, [...ids]]));
  return JSON.stringify(result).length > MAX_CHANGED_LENGTH ? undefined : result;
}

/** The named records out of a state, read the way a load reads them. */
function pickRecords(tenantId: string, state: TransactionState, keys: RecordKeys) {
  const picked = createEmptyTransactionState(tenantId);
  picked.schemaVersion = 3;
  picked.paymentOperations = emptyPaymentOperationsState();
  const pick = (entityType: string, values: unknown) => {
    const ids = new Set(keys[entityType] ?? []);
    return (
      ids.size ? ((values ?? []) as Array<{ id: string }>).filter((value) => ids.has(value.id)) : []
    ) as never;
  };
  for (const key of transactionCollections) picked[key] = pick(`state:${key}`, state[key]);
  for (const key of paymentCollections)
    picked.paymentOperations[key] = pick(`payments:${key}`, state.paymentOperations?.[key]);
  return normalizeTransactionState(picked);
}

/** Replays and branch hubs hand the state to their own checks, so they always get all of it. */
function worksOnSelection(input: TransactionMutationCommit) {
  return (
    isSelectiveCommand(input.action) &&
    !input.replayContext &&
    !input.hybridWriter &&
    !input.verifyTransition &&
    !input.additionalStatements
  );
}

function reconstructState(tenantId: string, rows: AuthoritativeRow[]) {
  return normalizeTransactionState(storedState(tenantId, rows));
}

function storedState(tenantId: string, rows: AuthoritativeRow[]) {
  const state = createEmptyTransactionState(tenantId);
  state.schemaVersion = 3;
  state.paymentOperations = emptyPaymentOperationsState();
  for (const row of rows) {
    if (!isStateEntity(row.entity_type) || row.entity_type === ROOT_ENTITY) continue;
    const value = JSON.parse(row.payload_json) as never;
    if (row.entity_type.startsWith("state:")) {
      const key = row.entity_type.slice("state:".length) as (typeof transactionCollections)[number];
      if (transactionCollections.includes(key)) (state[key] as never[]).push(value);
      continue;
    }
    if (row.entity_type.startsWith("payments:")) {
      const key = row.entity_type.slice("payments:".length) as (typeof paymentCollections)[number];
      if (paymentCollections.includes(key)) (state.paymentOperations[key] as never[]).push(value);
    }
  }
  return state;
}

/**
 * The whole state after a command that worked on some of the records: its result, plus the
 * records it left alone, in the order they would have had (new ones first, then as stored).
 */
function joinUntouched(
  tenantId: string,
  worked: TransactionState,
  untouched: AuthoritativeRow[],
  rows: AuthoritativeRow[],
): TransactionState {
  const leftAlone = new Set(untouched);
  const workedRecords = new Map<string, unknown>();
  const collect = (entityType: string, values: unknown) => {
    for (const value of (values ?? []) as Array<{ id: string }>)
      workedRecords.set(`${entityType}:${value.id}`, value);
  };
  for (const key of transactionCollections) collect(`state:${key}`, worked[key]);
  for (const key of paymentCollections) collect(`payments:${key}`, worked.paymentOperations?.[key]);

  // One pass over the stored order; what is left of the worked records afterwards is new.
  const stored = new Map<string, unknown[]>();
  for (const row of rows) {
    let value: unknown;
    if (leftAlone.has(row)) value = JSON.parse(row.payload_json);
    else {
      const key = `${row.entity_type}:${row.entity_id}`;
      value = workedRecords.get(key);
      workedRecords.delete(key);
    }
    if (value === undefined) continue;
    const list = stored.get(row.entity_type);
    if (list) list.push(value);
    else stored.set(row.entity_type, [value]);
  }
  const join = (entityType: string, values: unknown) => [
    ...((values ?? []) as Array<{ id: string }>).filter((value) =>
      workedRecords.has(`${entityType}:${value.id}`),
    ),
    ...(stored.get(entityType) ?? []),
  ];
  const state = {
    ...worked,
    tenantId,
    paymentOperations: { ...worked.paymentOperations! },
  };
  for (const key of transactionCollections) state[key] = join(`state:${key}`, worked[key]) as never;
  for (const key of paymentCollections)
    state.paymentOperations[key] = join(
      `payments:${key}`,
      worked.paymentOperations?.[key],
    ) as never;
  return normalizeTransactionState(state);
}

function upsertEntity(
  db: D1Database,
  tenantId: string,
  entity: PersistedEntity,
  currentVersion: number,
) {
  return db
    .prepare(
      `INSERT INTO authoritative_records
        (tenant_id, entity_type, entity_id, branch_id, business_date, status, payload_json,
         version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(tenant_id, entity_type, entity_id) DO UPDATE SET
         branch_id = excluded.branch_id,
         business_date = excluded.business_date,
         status = excluded.status,
         payload_json = excluded.payload_json,
         version = authoritative_records.version + 1,
         updated_at = excluded.updated_at
       WHERE authoritative_records.version = ?`,
    )
    .bind(
      tenantId,
      entity.entityType,
      entity.entityId,
      entity.branchId ?? null,
      entity.businessDate ?? null,
      entity.status ?? null,
      entity.payloadJson,
      entity.createdAt,
      entity.updatedAt,
      currentVersion,
    );
}

/** A record the commit did not read: a plain insert, so an existing key fails the batch. */
function insertEntity(db: D1Database, tenantId: string, entity: PersistedEntity) {
  return db
    .prepare(
      `INSERT INTO authoritative_records
        (tenant_id, entity_type, entity_id, branch_id, business_date, status, payload_json,
         version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .bind(
      tenantId,
      entity.entityType,
      entity.entityId,
      entity.branchId ?? null,
      entity.businessDate ?? null,
      entity.status ?? null,
      entity.payloadJson,
      entity.createdAt,
      entity.updatedAt,
    );
}

/** Whether the stored capture flag still equals the value the commit read (bind: tenant, flag). */
const EVENT_CAPTURE_GUARD = `COALESCE((SELECT event_capture FROM tenant_state_read_models
  WHERE tenant_id = ?), 0) = CAST(? AS INTEGER)`;

type TransactionGuard = import("@/lib/seramet-repository").TransactionGuard;

/**
 * Who a commit is for, as far as hybrid branch authority is concerned (Phase 4).
 * - interactive: staff using the online system (and the browser offline queue);
 * - system: the cloud's own integrations and workers (provider webhooks, scheduled jobs);
 * - hybrid-holder: an installation's command replayed or delegated under its authority epoch,
 *   which must be confirmed (the branch LOCAL at it) or closed with the command within its bound.
 */
export type HybridWriter =
  | { kind: "interactive" }
  | { kind: "system" }
  | {
      kind: "hybrid-holder";
      deviceId: string;
      branchId: string;
      epoch: number;
      /** The command's upload sequence; a closed epoch accepts commands up to its bound. */
      uploadSequence: number;
    };

export class HybridWriterFenced extends Error {
  constructor(readonly writer: HybridWriter["kind"]) {
    super("Hybrid branch authority refused this write");
  }

  asOperationError() {
    return new ServerOperationError(
      "HYBRID_WRITER_FENCED",
      409,
      this.writer === "hybrid-holder"
        ? "This till's authority for the branch has changed; its command is held for review"
        : "This branch is currently run by its local till; record this on the till, or ask a manager to hand the branch back to the online system",
    );
  }
}

/** Branches and existing records a commit writes, for the hybrid authority guard. */
function hybridTouchedRecords(
  nextEntities: PersistedEntity[],
  currentByKey: Map<string, AuthoritativeRow>,
  currentDomainRows: AuthoritativeRow[],
) {
  const branches = new Set<string>();
  const existing = new Set<string>();
  const nextKeys = new Set<string>();
  for (const entity of nextEntities) {
    const key = `${entity.entityType}:${entity.entityId}`;
    nextKeys.add(key);
    const current = currentByKey.get(key);
    if (current?.payload_json === entity.payloadJson) continue;
    if (entity.branchId) branches.add(entity.branchId);
    if (current) {
      if (current.branch_id) branches.add(current.branch_id);
      existing.add(`${entity.entityType}|${entity.entityId}`);
    }
  }
  for (const row of currentDomainRows) {
    if (nextKeys.has(`${row.entity_type}:${row.entity_id}`)) continue;
    if (row.branch_id) branches.add(row.branch_id);
    existing.add(`${row.entity_type}|${row.entity_id}`);
  }
  return { branches: [...branches].sort(), existing: [...existing].sort() };
}

/**
 * The guard predicate evaluated inside the commit's own statement, so no lease change can slip
 * between a check and the write. Nothing is added unless the commit writes something.
 */
function hybridWriterGuard(
  tenantId: string,
  writer: HybridWriter,
  touched: { branches: string[]; existing: string[] },
): TransactionGuard | undefined {
  if (!touched.branches.length && !touched.existing.length) return undefined;
  const branches = JSON.stringify(touched.branches);
  const existing = JSON.stringify(touched.existing);
  if (writer.kind === "interactive")
    return {
      predicate: `NOT EXISTS (SELECT 1 FROM hybrid_branch_authority ha
        WHERE ha.tenant_id = ? AND ha.mode = 'LOCAL'
          AND ha.branch_id IN (SELECT value FROM json_each(CAST(? AS TEXT))))
        AND NOT EXISTS (SELECT 1 FROM hybrid_owned_records o
          JOIN hybrid_branch_authority ha ON ha.tenant_id = o.tenant_id AND ha.mode = 'LOCAL'
            AND ha.device_id = o.device_id
          WHERE o.tenant_id = ?
            AND (o.entity_type || '|' || o.entity_id) IN (SELECT value FROM json_each(CAST(? AS TEXT))))`,
      bindings: [tenantId, branches, tenantId, existing],
    };
  if (writer.kind === "system")
    return {
      predicate: `NOT EXISTS (SELECT 1 FROM hybrid_owned_records o
          JOIN hybrid_branch_authority ha ON ha.tenant_id = o.tenant_id AND ha.mode = 'LOCAL'
            AND ha.device_id = o.device_id
          WHERE o.tenant_id = ?
            AND (o.entity_type || '|' || o.entity_id) IN (SELECT value FROM json_each(CAST(? AS TEXT))))`,
      bindings: [tenantId, existing],
    };
  return {
    predicate: `NOT EXISTS (SELECT 1 FROM hybrid_branch_authority ha
        WHERE ha.tenant_id = ? AND ha.mode = 'LOCAL'
          AND ha.branch_id IN (SELECT value FROM json_each(CAST(? AS TEXT)))
          AND NOT (ha.device_id = ? AND ha.epoch = CAST(? AS INTEGER)))
      AND EXISTS (SELECT 1 FROM hybrid_authority_epochs he
        WHERE he.tenant_id = ? AND he.branch_id = ? AND he.epoch = CAST(? AS INTEGER)
          AND he.device_id = ?
          AND ((he.status = 'ACTIVE' AND EXISTS (SELECT 1 FROM hybrid_branch_authority hb
                  WHERE hb.tenant_id = he.tenant_id AND hb.branch_id = he.branch_id
                    AND hb.mode = 'LOCAL' AND hb.device_id = he.device_id AND hb.epoch = he.epoch))
            OR he.accept_through_sequence >= CAST(? AS INTEGER)))`,
    bindings: [
      tenantId,
      branches,
      writer.deviceId,
      writer.epoch,
      tenantId,
      writer.branchId,
      writer.epoch,
      writer.deviceId,
      writer.uploadSequence,
    ],
  };
}

/** Each record this commit creates, changes or removes, in the order the commit writes them. */
function recordChanges(
  nextEntities: PersistedEntity[],
  currentByKey: Map<string, AuthoritativeRow>,
  currentDomainRows: AuthoritativeRow[],
): RecordChange[] {
  const changes: RecordChange[] = [];
  const nextKeys = new Set<string>();
  for (const entity of nextEntities) {
    const key = `${entity.entityType}:${entity.entityId}`;
    nextKeys.add(key);
    const current = currentByKey.get(key);
    if (current?.payload_json === entity.payloadJson) continue;
    changes.push({
      entityType: entity.entityType,
      entityId: entity.entityId,
      ...(current ? { before: snapshotOf(current) } : {}),
      after: {
        branchId: entity.branchId ?? null,
        businessDate: entity.businessDate ?? null,
        status: entity.status ?? null,
        payloadJson: entity.payloadJson,
      },
    });
  }
  for (const row of currentDomainRows) {
    if (nextKeys.has(`${row.entity_type}:${row.entity_id}`)) continue;
    changes.push({ entityType: row.entity_type, entityId: row.entity_id, before: snapshotOf(row) });
  }
  return changes;
}

function snapshotOf(row: AuthoritativeRow): RecordSnapshot {
  return {
    branchId: row.branch_id,
    businessDate: row.business_date,
    status: row.status,
    payloadJson: row.payload_json,
    version: Number(row.version),
  };
}

function isStateEntity(entityType: string) {
  return (
    entityType === ROOT_ENTITY ||
    entityType.startsWith("state:") ||
    entityType.startsWith("payments:")
  );
}

function stringValue(value: unknown) {
  return typeof value === "string" && value ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseObject(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function convertTenderUsingQuote(input: {
  tenderAmountMinor: number;
  baseMinorDigits: number;
  tenderMinorDigits: number;
  rateNumerator: number;
  rateDenominator: number;
}) {
  const numerator =
    BigInt(input.tenderAmountMinor) *
    BigInt(input.rateNumerator) *
    10n ** BigInt(input.baseMinorDigits);
  const denominator = BigInt(input.rateDenominator) * 10n ** BigInt(input.tenderMinorDigits);
  const result = Number((numerator + denominator / 2n) / denominator);
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new ServerOperationError(
      "VALIDATION_FAILED",
      400,
      "FX conversion exceeds safe precision",
    );
  }
  return result;
}

type CrmLoyaltyProgramRow = {
  id: string;
  earning_type: "SPEND" | "ITEM" | "CATEGORY" | "VISIT" | "BONUS";
  spend_minor_per_point: number | null;
  minimum_spend_minor: number;
  rounding_policy: "FLOOR" | "NEAREST" | "CEILING";
  expiry_type: "NONE" | "FIXED_DATE" | "DAYS_AFTER_EARN";
  expiry_days: number | null;
  expiry_date: string | null;
  eligible_branches_json: string;
  eligible_channels_json: string;
};

function isCompletedCustomerOrder(value: Record<string, unknown>) {
  const paymentStatus = stringValue(value["paymentStatus"]);
  const status = stringValue(value["status"]);
  return status === "PAID" && ["PAID", "PROVIDER_RECEIVABLE"].includes(paymentStatus ?? "");
}

function crmProgramEligible(program: CrmLoyaltyProgramRow, branchId: string, channel: string) {
  const branches = stringArray(program.eligible_branches_json);
  const channels = stringArray(program.eligible_channels_json);
  return (
    (!branches.length || branches.includes(branchId)) &&
    (!channels.length || channels.includes(channel))
  );
}

function crmEarnedPoints(
  program: CrmLoyaltyProgramRow,
  netSpendMinor: number,
  tier: { points_multiplier_numerator: number; points_multiplier_denominator: number } | null,
) {
  let base = 0;
  if (program.earning_type === "SPEND" && program.spend_minor_per_point) {
    const raw = netSpendMinor / program.spend_minor_per_point;
    base =
      program.rounding_policy === "CEILING"
        ? Math.ceil(raw)
        : program.rounding_policy === "NEAREST"
          ? Math.round(raw)
          : Math.floor(raw);
  } else if (program.earning_type === "VISIT") {
    base = 1;
  }
  const numerator = tier?.points_multiplier_numerator ?? 1;
  const denominator = tier?.points_multiplier_denominator ?? 1;
  const result = Math.floor((base * numerator) / denominator);
  return Number.isSafeInteger(result) ? result : 0;
}

function crmPointsExpiry(program: CrmLoyaltyProgramRow, occurredAt: string) {
  if (program.expiry_type === "FIXED_DATE") return program.expiry_date;
  if (program.expiry_type === "DAYS_AFTER_EARN" && program.expiry_days) {
    const expires = new Date(occurredAt);
    expires.setUTCDate(expires.getUTCDate() + program.expiry_days);
    return expires.toISOString();
  }
  return null;
}

function stringArray(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function legacyMovementType(value: string | undefined) {
  switch (value) {
    case "RECEIPT":
      return "PURCHASE_RECEIPT";
    case "SALE_CONSUMPTION":
      return "SALE_CONSUMPTION";
    case "WASTAGE":
      return "WASTAGE";
    case "ADJUSTMENT":
      return "MANUAL_ADJUSTMENT";
    case "TRANSFER_IN":
      return "TRANSFER_IN";
    case "TRANSFER_OUT":
      return "TRANSFER_OUT";
    default:
      return null;
  }
}

function legacyMovementAccounts(
  movementType: string,
  quantityMicro: number,
  mapping: {
    inventory_account_id: string;
    cogs_account_id: string;
    wastage_account_id: string;
    variance_account_id: string;
    accounting_mode: string;
  } | null,
) {
  if (!mapping || mapping.accounting_mode !== "PERPETUAL") return null;
  if (movementType === "SALE_CONSUMPTION") {
    return { debit: mapping.cogs_account_id, credit: mapping.inventory_account_id };
  }
  if (movementType === "WASTAGE") {
    return { debit: mapping.wastage_account_id, credit: mapping.inventory_account_id };
  }
  if (movementType === "MANUAL_ADJUSTMENT") {
    return quantityMicro > 0
      ? { debit: mapping.inventory_account_id, credit: mapping.variance_account_id }
      : { debit: mapping.variance_account_id, credit: mapping.inventory_account_id };
  }
  return null;
}

function dataQualityStatement(
  db: D1Database,
  tenantId: string,
  movementId: string,
  issueCode: string,
  message: string,
  stamp: string,
  branchId?: string,
) {
  return db
    .prepare(
      `INSERT INTO inventory_data_quality_issues
        (tenant_id,id,branch_id,entity_type,entity_id,issue_code,severity,message,status,detected_at)
       VALUES (?,?,?,?,?,?,'CRITICAL',?,'OPEN',?)
       ON CONFLICT(tenant_id,issue_code,entity_type,entity_id,status)
       DO UPDATE SET message=excluded.message,detected_at=excluded.detected_at`,
    )
    .bind(
      tenantId,
      crypto.randomUUID(),
      branchId ?? null,
      "INVENTORY_MOVEMENT",
      movementId,
      issueCode,
      message,
      stamp,
    );
}

const financiallyLockedActions = new Set([
  "commitGuestOrderReview",
  "voidOrder",
  "openPaymentDrawer",
  "recordDrawerCashMovement",
  "decideDrawerPayout",
  "applyUnallocatedPayment",
  "settleOverpayment",
  "decideOverpayment",
  "finishOverpaymentRefund",
  "holdOverpayment",
  "payOutTips",
  "undoTipPayout",
  "collectCashPayment",
  "holdOrder",
  "createOrder",
  "updateOrderDraft",
  "upsertOrderDraft",
  "upsertAndSendKitchen",
  "amendKitchenOrder",
  "prepareInvoiceForPayment",
  "applyConfiguredPayment",
  "settleInvoice",
  "applyVoucherRedemption",
  "applyGiftCardRedemption",
  "applyLoyaltyReward",
  "applyReservationDeposit",
  "recordRiderCollection",
  "recordDirectCompanyCollection",
  "recordRiderRemittance",
  "recordRiderBatchRemittance",
  "requestRefund",
  "approveRefund",
  "rejectRefund",
  "payOutRefund",
  "recordWastage",
  "approveWastage",
  "recordBreakage",
  "approveBreakage",
  "receivePurchaseOrder",
  "replaceCostControlSnapshot",
]);

async function sha256(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isConstraintError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /constraint|unique|mutation_commits/i.test(message);
}

/**
 * The transaction engine and settlement rules reject commands with plain errors
 * written for the cashier ("Open a cash drawer before collecting cash"). Return
 * them as validation failures so the till shows the reason instead of a generic
 * server failure. Typed errors keep their own status.
 */
function businessRuleErrors<T>(apply: () => T): T {
  try {
    return apply();
  } catch (error) {
    if (
      error instanceof PlatformConfigurationError ||
      (error instanceof Error && error.constructor === Error)
    )
      throw new ServerOperationError("VALIDATION_FAILED", 422, error.message);
    throw error;
  }
}
