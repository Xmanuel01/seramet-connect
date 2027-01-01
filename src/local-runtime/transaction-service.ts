import { exactDirectCollection } from "@/payments/mpesa-matching";
import { parseMajorAmount } from "@/payments/money";
import { randomUUID } from "node:crypto";
import { authorizeSerametMutation, SerametHttpError, type ServerActor } from "@/lib/seramet-auth";
import type { TransactionMutationResult } from "@/lib/seramet-repository";
import { filterStateForActor } from "@/lib/transaction-read-filter";
import {
  assertMutationScope,
  branchesForAction,
  explicitPosBranch,
  posDraftActions,
} from "@/lib/transaction-branch-scope";
import {
  configureTransactionRecordIdNamespace,
  transactionRecordIdNamespace,
  type TransactionState,
} from "@/lib/transaction-engine";
import { sha256Hex } from "@/hybrid/domain-events";
import { ingestionLimits } from "@/hybrid/ingestion-contract";
import { fingerprintedChanges, type FingerprintedChange } from "@/hybrid/business-fingerprint";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import type { D1Database } from "@/server/database/d1";
import { hydrateTenantConfiguration } from "@/server/database/authoritative-configuration";
import { ServerOperationError } from "@/server/errors";
import type { LocalAuthService } from "@/local-runtime/auth";
import { AuthorityError, type AuthorityService } from "@/local-runtime/authority";
import type { RuntimeConfig } from "@/local-runtime/config";
import { freeDiskBytes, type LocalSqliteDatabase } from "@/local-runtime/database";
import {
  hubChangedEntities,
  localCommandPolicies,
  referencedRecords,
  sensitiveAuthorisationHours,
  tenderOf,
} from "@/local-runtime/local-command-policy";
import type { RuntimeLogger } from "@/local-runtime/logger";
import type { SerialQueue } from "@/local-runtime/serial-queue";

/**
 * The local transaction engine (docs/hybrid/phase-3/TRANSACTION_LIFECYCLE.md).
 *
 * Runs a command through the same code the cloud runs: the shared authorization and branch
 * rules (`authorizeSerametMutation`, `explicitPosBranch`, `branchesForAction`,
 * `assertMutationScope`), the shared business rules (`applyServerMutation`) and the
 * authoritative repository's commit, which writes in one SQLite transaction the business
 * records, the inventory and ledger bridges, the idempotency record, the domain events (the
 * local outbox) and, through the trusted hook, the outbound command, the records this
 * installation now owns and the fiscal status of new documents. The caller is answered only
 * after that transaction has committed with `synchronous=FULL`.
 */
export class LocalCommandError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type Installation = {
  tenant_id: string;
  branch_id: string;
  device_id: string;
  record_namespace: string;
  state: string;
};

function collections(state: TransactionState) {
  const keys = new Map<string, Set<string>>();
  const add = (entityType: string, rows: unknown) => {
    if (!Array.isArray(rows)) return;
    const ids = new Set<string>();
    for (const row of rows)
      if (row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string")
        ids.add((row as { id: string }).id);
    keys.set(entityType, ids);
  };
  for (const [key, value] of Object.entries(state))
    if (key !== "paymentOperations") add(`state:${key}`, value);
  for (const [key, value] of Object.entries(state.paymentOperations ?? {}))
    add(`payments:${key}`, value);
  return keys;
}

export function createdRecords(before: TransactionState, after: TransactionState) {
  const previous = collections(before);
  const created: Array<{ entityType: string; entityId: string }> = [];
  for (const [entityType, ids] of collections(after)) {
    const known = previous.get(entityType) ?? new Set<string>();
    for (const id of ids) if (!known.has(id)) created.push({ entityType, entityId: id });
  }
  return created;
}

export type CommandDelegator = (command: {
  action: string;
  payload: unknown;
  actorId: string;
  idempotencyKey: string;
  epoch: number;
  fencingToken: string;
}) => Promise<{ revision: number; duplicate: boolean; orderId?: string }>;

const overpaymentIn = (payload: unknown, state: TransactionState) => {
  const id = (payload as { overpaymentId?: unknown } | null | undefined)?.overpaymentId;
  return typeof id === "string"
    ? state.paymentOperations?.overpayments?.find((row) => row.id === id)
    : undefined;
};

export class LocalTransactionService {
  readonly repository: D1AuthoritativeTransactionRepository;
  /** Set by the runtime when the till can reach the cloud (Phase 4 delegation). */
  delegator: CommandDelegator | undefined;

  constructor(
    private readonly database: LocalSqliteDatabase,
    private readonly config: RuntimeConfig,
    private readonly authority: AuthorityService,
    private readonly auth: LocalAuthService,
    private readonly queue: SerialQueue,
    private readonly logger: RuntimeLogger,
    private readonly databasePath: string,
  ) {
    // Ledger posting on, as the cloud runs in production.
    this.repository = new D1AuthoritativeTransactionRepository(database, {
      requireInvoiceLedger: true,
    });
  }

  installation() {
    const row = this.database.get<Installation>(
      "SELECT tenant_id, branch_id, device_id, record_namespace, state FROM local_installation WHERE id=1",
    );
    if (!row || row.state !== "READY")
      throw new LocalCommandError(
        503,
        "INSTALLATION_NOT_READY",
        "This till has not been set up yet",
      );
    return row;
  }

  async loadConfiguration(force = false) {
    const installation = this.installation();
    await hydrateTenantConfiguration(this.database, {}, installation.tenant_id, force);
  }

  /** Read for the till: the branch's working state (the local store holds only this branch). */
  async readState(actor: ServerActor) {
    if (!actor.permissions.includes("orders.view") && !actor.permissions.includes("orders.create"))
      throw new LocalCommandError(403, "PERMISSION_DENIED", "Order access is required");
    const installation = this.installation();
    await this.loadConfiguration();
    const [state, revision] = await Promise.all([
      this.repository.loadState(installation.tenant_id),
      this.repository.revision(installation.tenant_id),
    ]);
    // The same read rules as the cloud: branch scope, and staff pay only for payroll and finance.
    return { state: filterStateForActor(state, actor), revision };
  }

  async execute(input: {
    actor: ServerActor;
    action: string;
    payload: unknown;
    idempotencyKey: string;
    expectedRevision?: number;
    selectedBranchId?: string | null;
  }) {
    const policy = localCommandPolicies[input.action];
    if (!policy)
      throw new LocalCommandError(
        422,
        "NOT_ELIGIBLE_OFFLINE",
        `${input.action} is not available on the local till; it needs the cloud`,
      );
    if (!/^[A-Za-z0-9:_-]{8,200}$/.test(input.idempotencyKey))
      throw new LocalCommandError(400, "IDEMPOTENCY_KEY_REQUIRED", "A command key is required");
    return this.queue.run(async () => {
      const installation = this.installation();
      const authority = this.authority.requireLocalAuthority();
      const free = freeDiskBytes(this.databasePath);
      if (free !== null && free < this.config.database.minimumFreeBytes)
        throw new LocalCommandError(
          507,
          "INSUFFICIENT_DISK_SPACE",
          "The till's disk is nearly full; free space before taking more orders",
        );
      if (
        policy.sensitive &&
        this.auth.authorisationAgeHours(input.actor.id) > sensitiveAuthorisationHours
      )
        throw new LocalCommandError(
          403,
          "ONLINE_VERIFICATION_REQUIRED",
          "This step needs your access confirmed online first",
        );
      await this.loadConfiguration();
      const current = await this.repository.loadState(installation.tenant_id);
      this.assertTender(
        policy,
        input.payload,
        installation.tenant_id,
        installation.branch_id,
        current,
      );
      let cloudOwned: LocalCommandError | undefined;
      try {
        this.assertOwnership(input.payload, current);
      } catch (error) {
        // Phase 4: a record the cloud owns (a marketplace order, for example) is changed in the
        // cloud, through the installation's epoch, while the till is online. Offline it waits.
        if (
          error instanceof LocalCommandError &&
          error.code === "RECORD_OWNED_BY_CLOUD" &&
          this.delegator &&
          authority.source === "CLOUD"
        )
          cloudOwned = error;
        else throw error;
      }
      const validatePosBranch = (state: TransactionState) => {
        if (!posDraftActions.has(input.action)) return;
        const payload = input.payload as
          | { draft?: { branchId?: string; branch?: string; tenantId?: string }; orderId?: string }
          | undefined;
        explicitPosBranch({
          actor: input.actor,
          selectedBranchId: input.selectedBranchId ?? installation.branch_id,
          requestedScope: null,
          draft: payload?.draft,
          existing: payload?.orderId
            ? state.orders.find((order) => order.id === payload.orderId)
            : undefined,
          existingOrderId: payload?.orderId,
        });
      };
      const authorize = () => {
        authorizeSerametMutation(input.actor, input.action);
        validatePosBranch(current);
        const branches = branchesForAction(current, input.action, input.payload);
        branches.forEach((branchId) =>
          authorizeSerametMutation(input.actor, input.action, input.actor.tenantId, branchId),
        );
      };
      try {
        authorize();
      } catch (error) {
        throw this.translate(error);
      }
      this.assertOverpaymentCurrent(input.payload, current, Boolean(cloudOwned));
      if (cloudOwned) {
        let delegated: { revision: number; duplicate: boolean; orderId?: string };
        // With no answer the cloud may still be at work on it, so the guard outlasts the request.
        this.markDelegatedOverpayment(
          input.payload,
          current,
          Date.now() + 2 * this.config.sync.requestTimeoutMs,
        );
        try {
          delegated = await this.delegator!({
            action: input.action,
            payload: input.payload,
            actorId: input.actor.id,
            idempotencyKey: input.idempotencyKey,
            epoch: authority.epoch,
            fencingToken: authority.fencingToken,
          });
        } catch (error) {
          this.logger.warn("command.delegation_failed", {
            action: input.action,
            message: (error as Error).message,
          });
          throw new LocalCommandError(
            503,
            "CLOUD_RECORD_NEEDS_CONNECTION",
            "This was started on the online system; it can be changed here only while the till is connected",
            cloudOwned.details,
          );
        }
        this.markDelegatedOverpayment(input.payload, current, Date.now());
        this.logger.info("command.delegated", {
          action: input.action,
          revision: delegated.revision,
        });
        return {
          ok: true as const,
          state: filterStateForActor(current, input.actor),
          revision: await this.repository.revision(installation.tenant_id),
          duplicate: delegated.duplicate,
          orderId: delegated.orderId,
          localSequence: null,
          authorityEpoch: authority.epoch,
          delegated: true as const,
        };
      }
      const requestHash = await sha256Hex(
        JSON.stringify({ action: input.action, payload: input.payload ?? null }),
      );
      const commandId = randomUUID();
      const correlationId = randomUUID();
      // Phase 4: the shared rules run under a fixed clock and an identifier stream seeded by the
      // command id, exactly as the cloud will replay them (docs/hybrid/phase-4/EVENT_ORDERING.md).
      const clockAt = new Date().toISOString();
      let changes: FingerprintedChange[] = [];
      let result: TransactionMutationResult;
      // Records created here carry the installation's namespace (ORD-<NS>-00001), so they can
      // never collide with records the cloud or another installation creates.
      const previousNamespace = transactionRecordIdNamespace();
      configureTransactionRecordIdNamespace(installation.record_namespace);
      try {
        result = await this.repository.commitMutation({
          replayContext: {
            clock: clockAt,
            uuidSeed: commandId,
            recordNamespace: installation.record_namespace,
          },
          verifyTransition: async (before, after) => {
            changes = await fingerprintedChanges(before, after);
            // The cloud refuses a command with more changes than this, so committing it here
            // would leave a sale that can never upload and would block every sale after it.
            if (changes.length > ingestionLimits.maxChangesPerCommand)
              throw new ServerOperationError(
                "VALIDATION_FAILED",
                422,
                "This change is too large to record on the till; split it or make it online",
              );
          },
          actor: input.actor,
          action: input.action,
          payload: input.payload,
          idempotencyKey: input.idempotencyKey,
          requestHash,
          correlationId,
          ...(input.expectedRevision !== undefined
            ? { expectedRevision: input.expectedRevision }
            : {}),
          deviceId: installation.device_id,
          validateTransition: (before, after) => {
            validatePosBranch(before);
            assertMutationScope(before, after, input.actor);
          },
          additionalStatements: async (db, commit) =>
            this.commitStatements(db, {
              installation,
              authority,
              commandId,
              action: input.action,
              actorId: input.actor.id,
              idempotencyKey: input.idempotencyKey,
              payload: input.payload,
              payloadHash: requestHash,
              baseRevision: commit.baseRevision,
              newRevision: commit.newRevision,
              stamp: commit.stamp,
              created: createdRecords(current, commit.state),
              clockAt,
              changes,
            }),
        });
      } catch (error) {
        // A commit refused by the authority fence: report the suspension, not a conflict.
        const now = this.authority.current();
        if (now.epoch !== authority.epoch || now.fencingToken !== authority.fencingToken)
          throw new AuthorityError(
            409,
            "LOCAL_WRITE_AUTHORITY_CHANGED",
            "Local selling was suspended",
          );
        throw this.translate(error);
      } finally {
        configureTransactionRecordIdNamespace(previousNamespace);
      }
      const outbound = this.database.get<{ local_sequence: number }>(
        "SELECT local_sequence FROM local_outbound_commands WHERE idempotency_key=?",
        input.idempotencyKey,
      );
      this.logger.info("command.committed", {
        action: input.action,
        revision: result.revision,
        duplicate: result.duplicate,
        localSequence: outbound?.local_sequence ?? null,
      });
      return {
        ok: true as const,
        state: filterStateForActor(result.state, input.actor),
        revision: result.revision,
        duplicate: result.duplicate,
        orderId: result.orderId,
        localSequence: outbound?.local_sequence ?? null,
        authorityEpoch: authority.epoch,
      };
    });
  }

  /**
   * Records an external payment reference (M-Pesa code, card slip) taken while offline. It is
   * kept as MANUALLY_RECORDED_UNVERIFIED and does not settle the invoice: only the payment
   * provider or the approved reconciliation workflow, online, can confirm it. A reference can
   * be recorded once per payment method.
   */
  async recordPaymentReference(input: {
    actor: ServerActor;
    invoiceId: string;
    paymentMethodId: string;
    reference: string;
    amountMinor: number;
  }) {
    return this.queue.run(async () => {
      const installation = this.installation();
      const authority = this.authority.requireLocalAuthority();
      if (!input.actor.permissions.includes("payments.collect"))
        throw new LocalCommandError(
          403,
          "PERMISSION_DENIED",
          "Payment collection permission is required",
        );
      const reference = input.reference.trim().toUpperCase().replace(/\s+/g, "");
      if (!/^[A-Z0-9-]{6,40}$/.test(reference))
        throw new LocalCommandError(
          400,
          "INVALID_REFERENCE",
          "Enter the payment reference as printed",
        );
      if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0)
        throw new LocalCommandError(400, "INVALID_AMOUNT", "Enter a positive amount");
      const method = this.database.get<{ id: string; category: string }>(
        "SELECT id, category FROM payment_methods WHERE tenant_id=? AND active=1 AND (id=? OR code=?)",
        installation.tenant_id,
        input.paymentMethodId,
        input.paymentMethodId,
      );
      if (!method)
        throw new LocalCommandError(404, "PAYMENT_METHOD_UNKNOWN", "Unknown payment method");
      if (method.category === "CASH")
        throw new LocalCommandError(
          400,
          "CASH_NEEDS_NO_REFERENCE",
          "Settle cash on the till instead",
        );
      const state = await this.repository.loadState(installation.tenant_id);
      const bill = state.bills.find((row) => row.id === input.invoiceId);
      if (!bill) throw new LocalCommandError(404, "INVOICE_NOT_FOUND", "Invoice not found");
      this.assertOwnership({ invoiceId: input.invoiceId }, state);
      const outstandingMinor = Math.round((bill.total - bill.paid) * 100);
      const pendingMinor = Number(
        this.database.get<{ n: number }>(
          "SELECT COALESCE(SUM(amount_minor),0) AS n FROM local_payment_references WHERE invoice_id=? AND status='MANUALLY_RECORDED_UNVERIFIED'",
          input.invoiceId,
        )?.n ?? 0,
      );
      if (input.amountMinor + pendingMinor > outstandingMinor)
        throw new LocalCommandError(
          409,
          "AMOUNT_EXCEEDS_OUTSTANDING",
          "This is more than the invoice still owes",
        );
      const currency = this.database.get<{ default_currency: string }>(
        "SELECT default_currency FROM tenants WHERE id=?",
        installation.tenant_id,
      )?.default_currency;
      const id = randomUUID();
      try {
        this.database.run(
          `INSERT INTO local_payment_references (id,invoice_id,payment_method_id,payment_category,reference_normalized,amount_minor,currency,status,recorded_by,recorded_at,authority_epoch)
           VALUES (?,?,?,?,?,?,?,'MANUALLY_RECORDED_UNVERIFIED',?,?,?)`,
          id,
          input.invoiceId,
          method.id,
          method.category,
          reference,
          input.amountMinor,
          currency ?? "",
          input.actor.id,
          new Date().toISOString(),
          authority.epoch,
        );
      } catch (error) {
        if (/UNIQUE/i.test((error as Error).message))
          throw new LocalCommandError(
            409,
            "DUPLICATE_PAYMENT_REFERENCE",
            "This reference was already recorded",
          );
        throw error;
      }
      return {
        ok: true as const,
        id,
        status: "MANUALLY_RECORDED_UNVERIFIED" as const,
        invoiceSettled: false,
        message: "Recorded for verification online. The invoice stays unpaid until then.",
      };
    });
  }

  private assertTender(
    policy: (typeof localCommandPolicies)[string],
    payload: unknown,
    tenantId: string,
    branchId: string,
    state: TransactionState,
  ) {
    const tender = tenderOf(policy, payload);
    if (!tender) return;
    let category = tender.category;
    let method: { id: string; category: string; provider_connection_id: string | null } | undefined;
    if (tender.methodId !== undefined) {
      method = this.database.get<{
        id: string;
        category: string;
        provider_connection_id: string | null;
      }>(
        "SELECT id, category, provider_connection_id FROM payment_methods WHERE tenant_id=? AND active=1 AND (id=? OR code=?)",
        tenantId,
        tender.methodId,
        tender.methodId,
      );
      category = method?.category;
    }
    if (category === "CASH") return;
    // Phase 4: a reference the cloud verified against provider evidence may settle the invoice it
    // was recorded for, for exactly its amount and method (docs/hybrid/phase-4/PAYMENT_VERIFICATION.md).
    const settle = ((payload ?? {}) as { input?: Record<string, unknown> }).input ?? {};
    const verified =
      policy.tender === "settleInvoice" && tender.methodId !== undefined
        ? this.database.get<{ id: string; currency: string; amount_minor: number }>(
            `SELECT r.id, r.currency, r.amount_minor FROM local_payment_references r JOIN payment_methods m
               ON m.tenant_id=? AND m.id=r.payment_method_id
             WHERE r.status='EXTERNALLY_VERIFIED' AND r.invoice_id=? AND (m.id=? OR m.code=?)
               AND r.amount_minor=? AND r.reference_normalized=?`,
            tenantId,
            String(settle["invoiceId"] ?? ""),
            tender.methodId,
            tender.methodId,
            Math.round(Number(settle["amount"] ?? 0) * 100),
            String(settle["reference"] ?? "")
              .trim()
              .toUpperCase()
              .replace(/\s+/g, ""),
          )
        : undefined;
    if (verified) {
      const bill = state.bills.find((b) => b.id === String(settle["invoiceId"] ?? ""));
      if (
        !bill ||
        parseMajorAmount(Math.max(0, bill.total - bill.paid), verified.currency) <
          verified.amount_minor
      )
        throw new LocalCommandError(
          409,
          "AMOUNT_EXCEEDS_OUTSTANDING",
          "The verified reference exceeds the outstanding invoice",
        );
      if (
        method?.provider_connection_id &&
        !exactDirectCollection(state, {
          tenantId,
          branchId,
          methodId: method.id,
          connectionId: method.provider_connection_id,
          reference: String(settle["reference"] ?? ""),
          currency: verified.currency,
          amountMinor: verified.amount_minor,
        })
      )
        throw new LocalCommandError(
          409,
          "PROVIDER_COLLECTION_NOT_SYNCED",
          "Wait for the confirmed M-Pesa collection to synchronize before settling",
        );
      return;
    }
    throw new LocalCommandError(
      409,
      "EXTERNAL_PAYMENT_UNAVAILABLE_OFFLINE",
      "Only cash can be settled on the local till. Record the reference for later verification instead.",
    );
  }

  /** Phase 3 single-writer rule: change only records this installation created. */
  private assertOwnership(payload: unknown, current: TransactionState) {
    const existing = collections(current);
    for (const ref of referencedRecords(payload)) {
      if (hubChangedEntities.has(ref.entityType)) continue;
      if (!existing.get(ref.entityType)?.has(ref.entityId)) continue;
      const owned = this.database.get<{ n: number }>(
        "SELECT 1 AS n FROM local_owned_records WHERE entity_type=? AND entity_id=?",
        ref.entityType,
        ref.entityId,
      );
      if (!owned)
        throw new LocalCommandError(
          409,
          "RECORD_OWNED_BY_CLOUD",
          "This was started on the online system; finish it there when the connection is back",
          { entityType: ref.entityType, entityId: ref.entityId },
        );
    }
  }

  /**
   * The same extra money must not be used here and online at once. Paying a bill the cloud owns
   * with it is done in the cloud, so that waits until this till's own work has reached the cloud,
   * and the next use waits until the cloud's has come back. Both take seconds while connected.
   */
  private assertOverpaymentCurrent(
    payload: unknown,
    current: TransactionState,
    delegating: boolean,
  ) {
    const row = overpaymentIn(payload, current);
    if (!row) return;
    if (delegating) {
      if (
        this.database.get(
          `SELECT 1 AS n FROM local_outbound_commands
           WHERE cloud_outcome IN ('QUARANTINED','BLOCKED') AND upload_status='REJECTED'
             AND (instr(COALESCE(changes_json,''), ?) > 0 OR instr(payload_json, ?) > 0) LIMIT 1`,
          row.id,
          row.id,
        )
      )
        throw new LocalCommandError(
          409,
          "OVERPAYMENT_UNDER_REVIEW",
          "An earlier change to this money is waiting for review online",
        );
      if (
        !this.database.get(
          "SELECT 1 AS n FROM local_outbound_commands WHERE upload_status='HELD' LIMIT 1",
        )
      )
        return;
    } else if (
      !this.database.get(
        `SELECT 1 AS n FROM local_delegated_records
         WHERE entity_type='payments:overpayments' AND entity_id=? AND version=?`,
        row.id,
        row.updatedAt,
      )
    )
      return;
    throw new LocalCommandError(
      409,
      "OVERPAYMENT_STILL_SYNCING",
      "The last change is still being sent online. Wait a few seconds and try again",
    );
  }

  /**
   * Written before the cloud is asked, so a lost answer or a restart keeps the guard. An inbound
   * pass begun after `clearAfter` removes it, as does the record itself changing.
   */
  private markDelegatedOverpayment(
    payload: unknown,
    current: TransactionState,
    clearAfter: number,
  ) {
    const row = overpaymentIn(payload, current);
    if (row)
      this.database.run(
        `INSERT INTO local_delegated_records (entity_type, entity_id, version, clear_after)
         VALUES ('payments:overpayments', ?, ?, ?)
         ON CONFLICT(entity_type, entity_id) DO UPDATE SET
           version=excluded.version, clear_after=excluded.clear_after`,
        row.id,
        row.updatedAt,
        new Date(clearAfter).toISOString(),
      );
  }

  private async commitStatements(
    db: D1Database,
    input: {
      installation: Installation;
      authority: { epoch: number; fencingToken: string };
      commandId: string;
      action: string;
      actorId: string;
      idempotencyKey: string;
      payload: unknown;
      payloadHash: string;
      baseRevision: number;
      newRevision: number;
      stamp: string;
      created: Array<{ entityType: string; entityId: string }>;
      clockAt: string;
      changes: FingerprintedChange[];
    },
  ) {
    const { installation } = input;
    const statements = [
      // The authority fence: authority_epoch is NOT NULL, and is NULL unless the grant read
      // before the commit is still the current one, so a stale grant fails the whole commit.
      db
        .prepare(
          `INSERT INTO local_outbound_commands
            (command_id, idempotency_key, tenant_id, branch_id, device_id, authority_epoch,
             fencing_token, action, actor_id, base_revision, new_revision, payload_json,
             payload_hash, first_event_sequence, last_event_sequence, committed_at, clock_at,
             changes_json, namespace_epoch)
           VALUES (?,?,?,?,?,
             (SELECT CASE WHEN mode='LOCAL_AUTHORITY' AND epoch=? AND fencing_token=? THEN epoch END
              FROM local_authority WHERE id=1),
             ?,?,?,?,?,?,?,
             (SELECT MIN(sequence) FROM domain_events WHERE tenant_id=? AND commit_revision=?),
             (SELECT MAX(sequence) FROM domain_events WHERE tenant_id=? AND commit_revision=?),
             ?,?,?,
             (SELECT COALESCE(MAX(restore_epoch),0) FROM local_restore_fence))`,
        )
        .bind(
          input.commandId,
          input.idempotencyKey,
          installation.tenant_id,
          installation.branch_id,
          installation.device_id,
          input.authority.epoch,
          input.authority.fencingToken,
          input.authority.fencingToken,
          input.action,
          input.actorId,
          input.baseRevision,
          input.newRevision,
          JSON.stringify(input.payload ?? null),
          input.payloadHash,
          installation.tenant_id,
          input.newRevision,
          installation.tenant_id,
          input.newRevision,
          input.stamp,
          input.clockAt,
          JSON.stringify(input.changes),
        ),
    ];
    for (const record of input.created) {
      statements.push(
        db
          .prepare(
            `INSERT INTO local_owned_records (entity_type, entity_id, local_sequence)
             SELECT ?, ?, local_sequence FROM local_outbound_commands WHERE command_id=?
             ON CONFLICT(entity_type, entity_id) DO NOTHING`,
          )
          .bind(record.entityType, record.entityId, input.commandId),
      );
      if (record.entityType === "state:bills" || record.entityType === "state:receipts")
        statements.push(
          db
            .prepare(
              `INSERT INTO local_documents (document_id, document_type, fiscal_status, authority_epoch, created_at)
               VALUES (?,?,'NOT_SUBMITTED',?,?) ON CONFLICT(document_id) DO NOTHING`,
            )
            .bind(
              record.entityId,
              record.entityType === "state:bills" ? "INVOICE" : "RECEIPT",
              input.authority.epoch,
              input.stamp,
            ),
        );
    }
    return statements;
  }

  private translate(error: unknown) {
    if (error instanceof LocalCommandError || error instanceof AuthorityError) return error;
    if (error instanceof ServerOperationError)
      return new LocalCommandError(error.status, error.code, error.message);
    if (error instanceof SerametHttpError)
      return new LocalCommandError(
        error.status,
        error.status === 403 ? "PERMISSION_DENIED" : "REQUEST_REFUSED",
        error.message,
      );
    if (error instanceof Error && error.name === "TransactionConflictError")
      return new LocalCommandError(409, "CONFLICT", error.message);
    return error instanceof Error ? error : new Error(String(error));
  }
}
