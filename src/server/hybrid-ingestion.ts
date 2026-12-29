import { personalRoleSql } from "@/platform/personal-access";
import { isPrintAgentCommand, printAgentActor } from "@/hybrid/print-agent";
import { authorizeSerametMutation, SerametHttpError, type ServerActor } from "@/lib/seramet-auth";
import type { TransactionState } from "@/lib/transaction-engine";
import type { PermissionCode } from "@/platform/types";
import {
  assertMutationScope,
  branchesForAction,
  explicitPosBranch,
  posDraftActions,
} from "@/lib/transaction-branch-scope";
import type { D1Database, D1PreparedStatement } from "@/server/database/d1";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import { ServerOperationError } from "@/server/errors";
import { sha256Hex } from "@/hybrid/domain-events";
import {
  compareFingerprints,
  fingerprintedChanges,
  repricedOrderLines,
  type FingerprintDifference,
  type FingerprintedChange,
  type RepricedLine,
} from "@/hybrid/business-fingerprint";
import { parseMajorAmount } from "@/payments/money";
import { exactDirectCollection } from "@/payments/mpesa-matching";
import type { TransactionGuard } from "@/lib/seramet-repository";
import {
  classifyConflict,
  conflictTypeForReplayError,
  domainOfEntity,
  domainOfWorkflow,
  type ConflictType,
} from "@/hybrid/conflict-policy";
import {
  cloudIdempotencyKey,
  commandHashInput,
  ingestionLimits,
  type CommandResult,
  type LocalCommandSubmission,
} from "@/hybrid/ingestion-contract";
import { restoredRecordNamespace } from "@/hybrid/record-namespace";
import { localCommandPolicies, referencedRecords } from "@/local-runtime/local-command-policy";
import {
  auditStatement,
  SyncProtocolError,
  type SyncDeviceContext,
} from "@/server/hybrid-sync-store";
import { branchAuthority, commandAuthority, inboxStatement } from "@/server/hybrid-authority-store";

/**
 * Local-to-cloud ingestion (docs/hybrid/phase-4/EVENT_INGESTION_SPECIFICATION.md).
 *
 * For each uploaded command, in upload order:
 *  1. Order: the next expected sequence only; anything already processed is answered from the
 *     ingestion record, never processed again; a gap stops the batch (retryable).
 *  2. Integrity and eligibility: the payload hash, the command being one the till may run.
 *  3. Authority: the epoch and fencing token were issued by the cloud to this installation, and
 *     the epoch is active or the command is within what was handed back with it.
 *  4. Clock: not dated in the future beyond tolerance, nor before its epoch was granted.
 *  5. Dependencies: a command naming a record held for review waits with it (BLOCKED).
 *  6. People: the cloud rebuilds the actor from its own staff, branch assignment and roles.
 *  7. Replay: the shared business rules run in the cloud under the till's clock, identifier
 *     stream and record namespace, with the cloud's own configuration. An order line keeps the
 *     unit price the till charged (carried in the command, as for any sale); totals, payments,
 *     stock and everything else are recomputed by the cloud's rules, never imported. A till price
 *     that differs from the cloud's current catalogue price (a menu price changed during the
 *     outage) is accepted and noted in the audit log (HYBRID_OFFLINE_PRICE_DIFFERENCE).
 *  8. Divergence: the business fingerprints of what the replay changed must equal what the till
 *     recorded, or nothing is written and the command is held for review.
 *  9. Commit: business records, events, the ingestion record, record ownership and the upload
 *     high-water mark in one database transaction. Only then is the outcome returned.
 *
 * At-least-once delivery from the till, idempotent processing here: a command can be uploaded
 * any number of times and its business effects exist once (command key + ingestion record).
 */
export class DivergenceError extends Error {
  constructor(readonly differences: FingerprintDifference[]) {
    super("The replay produced different business records than the till recorded");
  }
}

type IngestedRow = {
  upload_sequence: number;
  command_id: string;
  payload_hash: string;
  outcome: string;
  conflict_id: string | null;
  cloud_revision: number | null;
};

type Outcome =
  | { kind: "accepted"; revision: number; duplicate: boolean }
  | { kind: "held"; type: ConflictType; detail: Record<string, unknown>; blocked: boolean }
  | { kind: "retry"; code: "CONCURRENT_CHANGE" | "STORAGE_UNAVAILABLE"; message: string };

/** A command as uploaded, or as reloaded for a retry, when only its fencing token's hash is kept. */
type HeldSubmission = LocalCommandSubmission & { fencingTokenHash?: string };

const MAX_SEQUENCE = 2_147_483_647;

/** The cloud's own view of the person, at the installation's branch (never the till's). */
export async function ingestionActor(
  db: D1Database,
  device: Pick<SyncDeviceContext, "tenantId" | "branchId" | "hardwareDeviceId">,
  actorId: string,
  at: string,
): Promise<ServerActor | { refused: string }> {
  const user = await db
    .prepare(
      `SELECT u.id, u.name, u.active, u.employment_status, u.effective_from, u.effective_until,
              b.name AS branch_name,
              (SELECT 1 FROM user_branches ub WHERE ub.tenant_id = u.tenant_id AND ub.user_id = u.id
                 AND ub.branch_id = ?) AS assigned
       FROM users u JOIN branches b ON b.tenant_id = u.tenant_id AND b.id = ?
       WHERE u.tenant_id = ? AND u.id = ?`,
    )
    .bind(device.branchId, device.branchId, device.tenantId, actorId)
    .first<{
      id: string;
      name: string;
      active: number;
      employment_status: string | null;
      effective_from: string | null;
      effective_until: string | null;
      branch_name: string;
      assigned: number | null;
    }>();
  if (!user) return { refused: "STAFF_UNKNOWN" };
  if (Number(user.active) !== 1 || (user.employment_status ?? "ACTIVE") !== "ACTIVE")
    return { refused: "STAFF_INACTIVE" };
  const when = Date.parse(at);
  if (user.effective_from && Date.parse(user.effective_from) > when)
    return { refused: "STAFF_NOT_YET_EFFECTIVE" };
  if (user.effective_until && Date.parse(user.effective_until) <= when)
    return { refused: "STAFF_NO_LONGER_EFFECTIVE" };
  if (Number(user.assigned) !== 1) return { refused: "STAFF_NOT_ASSIGNED_TO_BRANCH" };
  const [roles, granted] = await Promise.all([
    db
      .prepare(
        `SELECT r.id, r.name FROM user_roles ur JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
         WHERE ur.tenant_id = ? AND ur.user_id = ? AND r.active = 1 
         ORDER BY CASE WHEN ${personalRoleSql} THEN 1 ELSE 0 END, r.name`,
      )
      .bind(device.tenantId, actorId)
      .all<{ id: string; name: string }>(),
    db
      .prepare(
        `SELECT DISTINCT rp.permission_code FROM user_roles ur JOIN role_permissions rp
           ON rp.tenant_id = ur.tenant_id AND rp.role_id = ur.role_id
         JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id AND r.active = 1
         WHERE ur.tenant_id = ? AND ur.user_id = ?`,
      )
      .bind(device.tenantId, actorId)
      .all<{ permission_code: string }>(),
  ]);
  return {
    id: user.id,
    name: user.name,
    tenantId: device.tenantId,
    deviceId: device.hardwareDeviceId,
    roleIds: (roles.results ?? []).map((role) => role.id),
    permissions: (granted.results ?? []).map((row) => row.permission_code as PermissionCode),
    assignedBranchIds: [device.branchId],
    assignedBranches: [{ id: device.branchId, name: user.branch_name, isPrimary: true }],
    primaryBranchId: device.branchId,
    branchScope: { type: "BRANCH", branchId: device.branchId },
    branchId: device.branchId,
    branch: user.branch_name,
    role: roles.results?.[0]?.name ?? "Employee",
    authLevel: "POS_PIN",
    salesTerminal: true,
  };
}

function authorise(
  actor: ServerActor,
  device: Pick<SyncDeviceContext, "branchId">,
  state: TransactionState,
  action: string,
  payload: unknown,
) {
  authorizeSerametMutation(actor, action);
  validatePosBranch(actor, device, state, action, payload);
  for (const branchId of branchesForAction(state, action, payload))
    authorizeSerametMutation(actor, action, actor.tenantId, branchId);
}

function validatePosBranch(
  actor: ServerActor,
  device: Pick<SyncDeviceContext, "branchId">,
  state: TransactionState,
  action: string,
  payload: unknown,
) {
  if (!posDraftActions.has(action)) return;
  const body = payload as
    | { draft?: { branchId?: string; branch?: string; tenantId?: string }; orderId?: string }
    | undefined;
  explicitPosBranch({
    actor,
    selectedBranchId: device.branchId,
    requestedScope: null,
    draft: body?.draft,
    existing: body?.orderId ? state.orders.find((order) => order.id === body.orderId) : undefined,
    existingOrderId: body?.orderId,
  });
}

function entityKeys(command: Pick<LocalCommandSubmission, "payload" | "changes">) {
  const keys = new Set<string>();
  for (const ref of referencedRecords(command.payload))
    keys.add(`${ref.entityType}|${ref.entityId}`);
  for (const change of command.changes) keys.add(`${change.entityType}|${change.entityId}`);
  return [...keys].sort();
}

async function heldDependencies(
  db: D1Database,
  device: SyncDeviceContext,
  keys: string[],
  beforeSequence: number,
) {
  if (!keys.length) return [];
  const rows = await db
    .prepare(
      `SELECT DISTINCT upload_sequence FROM hybrid_held_records
       WHERE tenant_id = ? AND device_id = ? AND upload_sequence < CAST(? AS INTEGER)
         AND (entity_type || '|' || entity_id) IN (SELECT value FROM json_each(CAST(? AS TEXT)))
       ORDER BY upload_sequence`,
    )
    .bind(device.tenantId, device.deviceId, beforeSequence, JSON.stringify(keys))
    .all<{ upload_sequence: number }>();
  return (rows.results ?? []).map((row) => Number(row.upload_sequence));
}

function primaryDomain(command: Pick<LocalCommandSubmission, "action" | "changes">) {
  const financial = command.changes.find((change) =>
    ["PAYMENTS", "FINANCE"].includes(domainOfEntity(change.entityType)),
  );
  if (financial) return domainOfEntity(financial.entityType);
  return domainOfWorkflow(localCommandPolicies[command.action]?.workflow);
}

/** A replayed line whose till price differs from the cloud's current catalogue price. */
export type PriceDifference = {
  orderId: string;
  lineId: string;
  productId: string;
  item: string;
  tillPriceMinor: number;
  cloudPriceMinor: number;
  currency: string;
};

function onlinePriceMinor(payloadJson: unknown) {
  if (typeof payloadJson !== "string") return undefined;
  try {
    const online = (JSON.parse(payloadJson) as Record<string, unknown> | null)?.[
      "onlinePriceMinor"
    ];
    return typeof online === "number" && Number.isSafeInteger(online) && online >= 0
      ? online
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The lines a till charged at a price that is neither the branch's current catalogue price nor
 * the item's online price, typically because the menu price changed in the cloud during the
 * outage. Only noted: the sale stands at the till's price. Items not in the catalogue are not
 * compared.
 */
export async function catalogueDifferences(
  db: D1Database,
  device: Pick<SyncDeviceContext, "tenantId" | "branchId">,
  lines: readonly RepricedLine[],
): Promise<PriceDifference[]> {
  if (!lines.length) return [];
  const rows = await db
    .prepare(
      `SELECT m.id, m.currency, COALESCE(bs.selling_price_minor, m.selling_price_minor) AS price_minor,
              m.payload_json
       FROM menu_catalog_items m
       LEFT JOIN menu_item_branch_settings bs ON bs.tenant_id = m.tenant_id
         AND bs.menu_item_id = m.id AND bs.branch_id = ?
       WHERE m.tenant_id = ? AND m.id IN (SELECT value FROM json_each(CAST(? AS TEXT)))`,
    )
    .bind(
      device.branchId,
      device.tenantId,
      JSON.stringify([...new Set(lines.map((line) => line.productId))]),
    )
    .all<{ id: string; currency: string; price_minor: number | null; payload_json: unknown }>();
  const byId = new Map((rows.results ?? []).map((row) => [row.id, row]));
  const differences: PriceDifference[] = [];
  for (const line of lines) {
    const item = byId.get(line.productId);
    if (!item || item.price_minor === null) continue;
    let tillPriceMinor: number;
    try {
      tillPriceMinor = parseMajorAmount(line.unitPrice, item.currency);
    } catch {
      continue;
    }
    const cloudPriceMinor = Number(item.price_minor);
    if (
      tillPriceMinor === cloudPriceMinor ||
      tillPriceMinor === onlinePriceMinor(item.payload_json)
    )
      continue;
    differences.push({
      orderId: line.orderId,
      lineId: line.lineId,
      productId: line.productId,
      item: line.name.slice(0, 120),
      tillPriceMinor,
      cloudPriceMinor,
      currency: item.currency,
    });
  }
  return differences;
}

export class IngestionService {
  private readonly repository: D1AuthoritativeTransactionRepository;

  constructor(
    private readonly db: D1Database,
    readonly device: SyncDeviceContext,
    options: { requireInvoiceLedger: boolean },
  ) {
    this.repository = new D1AuthoritativeTransactionRepository(db, {
      requireInvoiceLedger: options.requireInvoiceLedger,
    });
  }

  private async ingestedAt(sequence: number) {
    return this.db
      .prepare(
        `SELECT upload_sequence, command_id, payload_hash, outcome, conflict_id, cloud_revision
         FROM hybrid_ingested_commands WHERE tenant_id = ? AND device_id = ? AND upload_sequence = ?`,
      )
      .bind(this.device.tenantId, this.device.deviceId, sequence)
      .first<IngestedRow>();
  }

  private async ingestedCommand(commandId: string) {
    return this.db
      .prepare(
        `SELECT upload_sequence, command_id, payload_hash, outcome, conflict_id, cloud_revision
         FROM hybrid_ingested_commands WHERE tenant_id = ? AND command_id = ?`,
      )
      .bind(this.device.tenantId, commandId)
      .first<IngestedRow & { device_id?: string }>();
  }

  private resultOf(row: IngestedRow): CommandResult {
    const outcome =
      row.outcome === "RETRIED"
        ? "ACCEPTED"
        : row.outcome === "DISMISSED"
          ? "QUARANTINED"
          : (row.outcome as CommandResult["outcome"]);
    return {
      uploadSequence: Number(row.upload_sequence),
      commandId: row.command_id,
      outcome: row.outcome === "ACCEPTED" || row.outcome === "RETRIED" ? "DUPLICATE" : outcome,
      ...(row.conflict_id ? { conflictId: row.conflict_id } : {}),
      ...(row.cloud_revision !== null ? { cloudRevision: Number(row.cloud_revision) } : {}),
    };
  }

  /** Processes a batch in order; stops at the first retryable condition. */
  async ingest(
    commands: LocalCommandSubmission[],
    pendingAfterBatch: number,
    now = new Date(),
  ): Promise<{
    results: CommandResult[];
    ingestSequence: number;
    stop?: { code: string; message: string; expectedSequence?: number; retryAfterMs: number };
  }> {
    const ordered = [...commands].sort((a, b) => a.uploadSequence - b.uploadSequence);
    for (let index = 1; index < ordered.length; index += 1)
      if (ordered[index]!.uploadSequence !== ordered[index - 1]!.uploadSequence + 1)
        throw new SyncProtocolError(
          400,
          "BATCH_NOT_CONTIGUOUS",
          "Upload sequences must be consecutive",
        );
    const results: CommandResult[] = [];
    let ingestSequence = this.device.ingestSequence;
    let stop:
      | { code: string; message: string; expectedSequence?: number; retryAfterMs: number }
      | undefined;
    for (const command of ordered) {
      if (
        new TextEncoder().encode(JSON.stringify(command.payload ?? null)).length >
        ingestionLimits.maxPayloadBytes
      )
        throw new SyncProtocolError(413, "PAYLOAD_TOO_LARGE", "A command payload is too large", {
          uploadSequence: command.uploadSequence,
        });
      if (command.uploadSequence <= ingestSequence) {
        const known = await this.ingestedAt(command.uploadSequence);
        if (
          known &&
          known.command_id === command.commandId &&
          known.payload_hash === command.payloadHash
        ) {
          results.push(this.resultOf(known));
          continue;
        }
        const elsewhere = await this.ingestedCommand(command.commandId);
        if (elsewhere && elsewhere.payload_hash === command.payloadHash) {
          // Already processed under another upload number (a restored till renumbered it).
          results.push({ ...this.resultOf(elsewhere), uploadSequence: command.uploadSequence });
          continue;
        }
        // The number is taken by a different command: the till was restored from an older
        // backup or renumbered wrongly. Nothing is overwritten; it must renumber above ours.
        stop = {
          code: "SEQUENCE_REUSED",
          message: "This upload number already holds a different command; renumber above it",
          expectedSequence: ingestSequence + 1,
          retryAfterMs: 0,
        };
        break;
      }
      if (command.uploadSequence !== ingestSequence + 1) {
        stop = {
          code: "OUT_OF_ORDER",
          message: "Upload the next command in order first",
          expectedSequence: ingestSequence + 1,
          retryAfterMs: 0,
        };
        break;
      }
      const duplicateElsewhere = await this.ingestedCommand(command.commandId);
      if (duplicateElsewhere) {
        if (duplicateElsewhere.payload_hash !== command.payloadHash)
          throw new SyncProtocolError(
            409,
            "COMMAND_ID_REUSED",
            "Command id reused with another payload",
          );
        // A restored till re-uploading under a new number a command we already have.
        await this.recordAlias(command, duplicateElsewhere, now);
        ingestSequence = command.uploadSequence;
        results.push({
          ...this.resultOf(duplicateElsewhere),
          uploadSequence: command.uploadSequence,
        });
        continue;
      }
      const outcome = await this.process(command, { mode: "ingest", now });
      if (outcome.kind === "retry") {
        stop = { code: outcome.code, message: outcome.message, retryAfterMs: 2_000 };
        break;
      }
      ingestSequence = command.uploadSequence;
      results.push(await this.finish(command, outcome, now));
    }
    await this.db
      .prepare(
        `UPDATE sync_devices SET reported_pending = ?, reported_at = ?,
           last_ingest_at = CASE WHEN ingest_sequence > ? THEN ? ELSE last_ingest_at END
         WHERE tenant_id = ? AND id = ?`,
      )
      .bind(
        stop ? pendingAfterBatch + (ordered.length - results.length) : pendingAfterBatch,
        now.toISOString(),
        this.device.ingestSequence,
        now.toISOString(),
        this.device.tenantId,
        this.device.deviceId,
      )
      .run();
    return { results, ingestSequence, ...(stop ? { stop } : {}) };
  }

  /** A command re-sent under a new number: record the number as already processed. */
  private async recordAlias(command: LocalCommandSubmission, original: IngestedRow, now: Date) {
    const stamp = now.toISOString();
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO hybrid_ingested_commands
            (tenant_id, device_id, upload_sequence, command_id, idempotency_key, action, actor_id,
             authority_epoch, payload_hash, clock_at, committed_at, outcome, cloud_revision,
             conflict_id, received_at, processed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DUPLICATE', ?, ?, ?, ?)`,
        )
        .bind(
          this.device.tenantId,
          this.device.deviceId,
          command.uploadSequence,
          // command_id is unique: the alias row carries a derived id that points to the original.
          `${original.command_id}#${command.uploadSequence}`,
          command.idempotencyKey,
          command.action,
          command.actorId,
          command.authorityEpoch,
          command.payloadHash,
          command.clockAt,
          command.committedAt,
          original.cloud_revision,
          original.conflict_id,
          stamp,
          stamp,
        ),
      this.advance(command.uploadSequence, stamp),
    ]);
  }

  private advance(sequence: number, stamp: string): D1PreparedStatement {
    return this.db
      .prepare(
        `UPDATE sync_devices SET ingest_sequence = ?, last_ingest_at = ?
         WHERE tenant_id = ? AND id = ? AND ingest_sequence = ?`,
      )
      .bind(sequence, stamp, this.device.tenantId, this.device.deviceId, sequence - 1);
  }

  private async verifiedSettlement(command: HeldSubmission): Promise<
    | false
    | undefined
    | {
        guard: TransactionGuard;
        invoiceId: string;
        collectionId?: string;
        collection?: Parameters<typeof exactDirectCollection>[1];
      }
  > {
    if (command.action !== "settleInvoice") return undefined;
    const nested = (command.payload as { input?: Record<string, unknown> } | null)?.input;
    if (!nested) return false;
    const method = await this.db
      .prepare(
        "SELECT id, category, provider_connection_id FROM payment_methods WHERE tenant_id=? AND active=1 AND (id=? OR code=?)",
      )
      .bind(
        this.device.tenantId,
        String(nested["paymentMethodId"]),
        String(nested["paymentMethodId"]),
      )
      .first<{ id: string; category: string; provider_connection_id: string | null }>();
    if (!method) return false;
    if (method.category === "CASH") return undefined;
    const invoiceId = String(nested["invoiceId"] ?? "");
    const reference = String(nested["reference"] ?? "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "");
    const row = await this.db
      .prepare(
        `SELECT id, amount_minor, currency, matched_source, matched_id
       FROM hybrid_payment_references WHERE tenant_id=? AND device_id=? AND branch_id=?
       AND invoice_id=? AND payment_method_id=? AND reference_normalized=? AND status='VERIFIED'`,
      )
      .bind(
        this.device.tenantId,
        this.device.deviceId,
        this.device.branchId,
        invoiceId,
        method.id,
        reference,
      )
      .first<{
        id: string;
        amount_minor: number;
        currency: string;
        matched_source: string;
        matched_id: string;
      }>();
    if (!row) return false;
    let amountMinor: number;
    try {
      amountMinor = parseMajorAmount(String(nested["amount"]), row.currency);
    } catch {
      return false;
    }
    if (amountMinor !== Number(row.amount_minor)) return false;
    if (method.provider_connection_id && row.matched_source !== "payments:transactions")
      return false;
    const guard = {
      predicate:
        "EXISTS (SELECT 1 FROM hybrid_payment_references WHERE tenant_id=? AND id=? AND device_id=? AND status='VERIFIED' AND matched_source=? AND matched_id=?)",
      bindings: [
        this.device.tenantId,
        row.id,
        this.device.deviceId,
        row.matched_source,
        row.matched_id,
      ],
    };
    return {
      guard,
      invoiceId,
      ...(method.provider_connection_id
        ? {
            collectionId: row.matched_id,
            collection: {
              tenantId: this.device.tenantId,
              branchId: this.device.branchId,
              methodId: method.id,
              connectionId: method.provider_connection_id,
              currency: row.currency,
              reference,
              amountMinor,
            },
          }
        : {}),
    };
  }

  /** Runs one command. Never writes for a held command; `finish` records the outcome. */
  async process(
    command: HeldSubmission,
    options: { mode: "ingest" | "retry"; now: Date; overrideFence?: boolean },
  ): Promise<Outcome> {
    const hold = (
      type: ConflictType,
      detail: Record<string, unknown>,
      blocked = false,
    ): Outcome => ({
      kind: "held",
      type,
      detail,
      blocked,
    });
    if (
      (await sha256Hex(commandHashInput(command.action, command.payload))) !== command.payloadHash
    )
      return hold("BUSINESS_RULE_REJECTED", { code: "PAYLOAD_HASH_MISMATCH" });
    if (!localCommandPolicies[command.action])
      return hold("BUSINESS_RULE_REJECTED", { code: "NOT_ELIGIBLE_FOR_LOCAL_EXECUTION" });
    const authority = await commandAuthority(this.db, this.device, {
      epoch: command.authorityEpoch,
      fencingTokenHash: command.fencingTokenHash ?? (await sha256Hex(command.fencingToken)),
      uploadSequence: command.uploadSequence,
    });
    const fenced = !authority.ok;
    if (fenced && !options.overrideFence)
      return hold("AUTHORITY_FENCED", { code: authority.code, epoch: command.authorityEpoch });
    const clock = Date.parse(command.clockAt);
    if (clock > options.now.getTime() + ingestionLimits.clockAheadToleranceMs)
      return hold("CLOCK_SKEW", { code: "CLOCK_AHEAD_OF_CLOUD", clockAt: command.clockAt });
    if (
      authority.ok &&
      clock < Date.parse(authority.epoch.granted_at) - ingestionLimits.clockAheadToleranceMs
    )
      return hold("CLOCK_SKEW", { code: "CLOCK_BEFORE_EPOCH", clockAt: command.clockAt });
    if (options.mode === "ingest") {
      const waitingFor = await heldDependencies(
        this.db,
        this.device,
        entityKeys(command),
        command.uploadSequence,
      );
      if (waitingFor.length) return hold("DEPENDENCY_BLOCKED", { waitingFor }, true);
    }
    const actor = isPrintAgentCommand(this.device.deviceId, command)
      ? printAgentActor({
          tenantId: this.device.tenantId,
          branchId: this.device.branchId,
          syncDeviceId: this.device.deviceId,
          hardwareDeviceId: this.device.hardwareDeviceId,
        })
      : await ingestionActor(this.db, this.device, command.actorId, command.clockAt);
    if ("refused" in actor) return hold("PERMISSION_REVOKED", { code: actor.refused });

    // Replay cannot trust the offline client to assert an external tender was verified.
    const proof = await this.verifiedSettlement(command);
    if (proof === false) return hold("PAYMENT_REFERENCE", { code: "PROVIDER_EVIDENCE_REQUIRED" });

    const recordNamespace = await restoredRecordNamespace(
      this.device.tenantId,
      this.device.deviceId,
      command.namespaceEpoch ?? 0,
    );
    let cloudChanges: FingerprintedChange[] = [];
    let priceDifferences: PriceDifference[] = [];
    try {
      const result = await this.repository.commitMutation({
        actor,
        action: command.action,
        payload: command.payload,
        idempotencyKey: cloudIdempotencyKey(this.device.deviceId, command.idempotencyKey),
        requestHash: command.payloadHash,
        correlationId: command.commandId,
        deviceId: this.device.hardwareDeviceId,
        replayContext: { clock: command.clockAt, uuidSeed: command.commandId, recordNamespace },
        ...(proof ? { guards: [proof.guard] } : {}),
        validateTransition: (before, after) => {
          authorise(actor, this.device, before, command.action, command.payload);
          assertMutationScope(before, after, actor);
          if (proof?.collection) {
            const original = exactDirectCollection(before, proof.collection);
            const applied = after.paymentOperations?.allocations.filter(
              (a) => a.paymentTransactionId === proof.collectionId,
            );
            if (
              !original ||
              original.id !== proof.collectionId ||
              applied?.length !== 1 ||
              applied[0]!.invoiceId !== proof.invoiceId ||
              applied[0]!.amountMinor !== proof.collection.amountMinor
            )
              throw new ServerOperationError(
                "INVALID_STATE_TRANSITION",
                409,
                "M-Pesa collection no longer matches this verified invoice",
              );
          }
        },
        verifyTransition: async (before, after) => {
          cloudChanges = await fingerprintedChanges(before, after);
          const differences = compareFingerprints(command.changes, cloudChanges);
          if (differences.length) throw new DivergenceError(differences);
          // The replay kept the till's line prices (they are part of what was compared above);
          // note any that the cloud's catalogue no longer agrees with.
          // A note never blocks the sale: if the catalogue cannot be read, nothing is noted.
          priceDifferences = await catalogueDifferences(
            this.db,
            this.device,
            repricedOrderLines(before, after),
          ).catch(() => []);
        },
        // A fenced command a reviewer chose to accept is written as the online system would
        // write it, so it is refused if another installation holds the branch now.
        ...(fenced
          ? {}
          : {
              hybridWriter: {
                deviceId: this.device.deviceId,
                branchId: this.device.branchId,
                epoch: command.authorityEpoch,
                uploadSequence: command.uploadSequence,
              },
            }),
        additionalStatements: async (db, commit) =>
          options.mode === "ingest"
            ? this.acceptStatements(
                db,
                command,
                commit.newRevision,
                commit.stamp,
                cloudChanges,
                priceDifferences,
              )
            : this.retryStatements(
                db,
                command,
                commit.newRevision,
                commit.stamp,
                cloudChanges,
                priceDifferences,
              ),
      });
      return { kind: "accepted", revision: result.revision, duplicate: result.duplicate };
    } catch (error) {
      if (error instanceof DivergenceError)
        return hold("BUSINESS_DIVERGENCE", {
          differences: error.differences.slice(0, 50),
          differenceCount: error.differences.length,
        });
      if (error instanceof SerametHttpError)
        return hold(error.status === 403 ? "PERMISSION_REVOKED" : "BUSINESS_RULE_REJECTED", {
          code: error.status === 403 ? "PERMISSION_DENIED" : "REQUEST_REFUSED",
          message: error.message.slice(0, 300),
        });
      if (error instanceof ServerOperationError) {
        if (error.code === "CONFLICT")
          return { kind: "retry", code: "CONCURRENT_CHANGE", message: error.message };
        if (error.code === "DATABASE_UNAVAILABLE")
          return { kind: "retry", code: "STORAGE_UNAVAILABLE", message: error.message };
        if (error.code === "HYBRID_WRITER_FENCED")
          return hold("AUTHORITY_FENCED", { code: "WRITER_FENCED_AT_COMMIT" });
        return hold(conflictTypeForReplayError(error), {
          code: error.code,
          message: error.message.slice(0, 300),
        });
      }
      // The database refuses entries in a closed month (PERIOD_CLOSED) and changes to a closed
      // day's invoices (BUSINESS_DATE_CLOSED): either holds the command, never fails the batch.
      if (error instanceof Error && /PERIOD_CLOSED|BUSINESS_DATE_CLOSED/.test(error.message))
        return hold("CLOSED_PERIOD", {
          code: /BUSINESS_DATE_CLOSED/.test(error.message)
            ? "BUSINESS_DATE_CLOSED"
            : "PERIOD_CLOSED",
          message: error.message.slice(0, 300),
        });
      if (error instanceof Error && error.name === "TransactionConflictError")
        return { kind: "retry", code: "CONCURRENT_CHANGE", message: error.message };
      throw error;
    }
  }

  private acceptStatements(
    db: D1Database,
    command: LocalCommandSubmission,
    revision: number,
    stamp: string,
    changes: FingerprintedChange[],
    priceDifferences: PriceDifference[],
  ) {
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO hybrid_ingested_commands
            (tenant_id, device_id, upload_sequence, command_id, idempotency_key, action, actor_id,
             authority_epoch, payload_hash, clock_at, committed_at, outcome, cloud_revision,
             received_at, processed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACCEPTED', ?, ?, ?)`,
        )
        .bind(
          this.device.tenantId,
          this.device.deviceId,
          command.uploadSequence,
          command.commandId,
          command.idempotencyKey,
          command.action,
          command.actorId,
          command.authorityEpoch,
          command.payloadHash,
          command.clockAt,
          command.committedAt,
          revision,
          stamp,
          stamp,
        ),
      ...this.ownershipStatements(db, command, changes),
      ...this.priceDifferenceStatements(db, command, priceDifferences, stamp),
      this.advance(command.uploadSequence, stamp),
    ];
    return Promise.resolve(statements);
  }

  private retryStatements(
    db: D1Database,
    command: LocalCommandSubmission,
    revision: number,
    stamp: string,
    changes: FingerprintedChange[],
    priceDifferences: PriceDifference[],
  ) {
    return Promise.resolve([
      db
        .prepare(
          `UPDATE hybrid_ingested_commands SET outcome = 'RETRIED', cloud_revision = ?, processed_at = ?
           WHERE tenant_id = ? AND device_id = ? AND upload_sequence = ?
             AND outcome IN ('QUARANTINED', 'BLOCKED')`,
        )
        .bind(revision, stamp, this.device.tenantId, this.device.deviceId, command.uploadSequence),
      db
        .prepare(
          "DELETE FROM hybrid_held_records WHERE tenant_id = ? AND device_id = ? AND upload_sequence = ?",
        )
        .bind(this.device.tenantId, this.device.deviceId, command.uploadSequence),
      ...this.ownershipStatements(db, command, changes),
      ...this.priceDifferenceStatements(db, command, priceDifferences, stamp),
    ]);
  }

  /** One audit record per command that sold lines at a price the catalogue no longer has. */
  private priceDifferenceStatements(
    db: D1Database,
    command: LocalCommandSubmission,
    differences: PriceDifference[],
    stamp: string,
  ) {
    if (!differences.length) return [];
    return [
      auditStatement(db, {
        tenantId: this.device.tenantId,
        branchId: this.device.branchId,
        actorId: `sync-device:${this.device.deviceId}`,
        deviceId: this.device.hardwareDeviceId,
        action: "HYBRID_OFFLINE_PRICE_DIFFERENCE",
        entityId: command.commandId,
        reason: "Sold on the till at a price that differs from the cloud's current menu price",
        metadata: {
          uploadSequence: command.uploadSequence,
          authorityEpoch: command.authorityEpoch,
          action: command.action,
          lines: differences.slice(0, 50),
          lineCount: differences.length,
        },
        stamp,
      }),
    ];
  }

  private ownershipStatements(
    db: D1Database,
    command: LocalCommandSubmission,
    changes: FingerprintedChange[],
  ) {
    return changes
      .filter((change) => change.created)
      .map((change) =>
        db
          .prepare(
            `INSERT INTO hybrid_owned_records
              (tenant_id, entity_type, entity_id, device_id, epoch, upload_sequence)
             VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, entity_type, entity_id) DO NOTHING`,
          )
          .bind(
            this.device.tenantId,
            change.entityType,
            change.entityId,
            this.device.deviceId,
            command.authorityEpoch,
            command.uploadSequence,
          ),
      );
  }

  /** Records the outcome of a processed command and returns its result. */
  private async finish(
    command: LocalCommandSubmission,
    outcome: Exclude<Outcome, { kind: "retry" }>,
    now: Date,
  ): Promise<CommandResult> {
    const stamp = now.toISOString();
    if (outcome.kind === "accepted") {
      if (outcome.duplicate) {
        // Committed earlier under the same key (for example delegated, or the ingestion record
        // was written by an earlier successful attempt): record the number, do nothing else.
        await this.db.batch([
          this.db
            .prepare(
              `INSERT INTO hybrid_ingested_commands
                (tenant_id, device_id, upload_sequence, command_id, idempotency_key, action, actor_id,
                 authority_epoch, payload_hash, clock_at, committed_at, outcome, cloud_revision,
                 received_at, processed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DUPLICATE', ?, ?, ?)
               ON CONFLICT(tenant_id, device_id, upload_sequence) DO NOTHING`,
            )
            .bind(
              this.device.tenantId,
              this.device.deviceId,
              command.uploadSequence,
              command.commandId,
              command.idempotencyKey,
              command.action,
              command.actorId,
              command.authorityEpoch,
              command.payloadHash,
              command.clockAt,
              command.committedAt,
              outcome.revision,
              stamp,
              stamp,
            ),
          this.advance(command.uploadSequence, stamp),
        ]);
        return {
          uploadSequence: command.uploadSequence,
          commandId: command.commandId,
          outcome: "DUPLICATE",
          cloudRevision: outcome.revision,
        };
      }
      return {
        uploadSequence: command.uploadSequence,
        commandId: command.commandId,
        outcome: "ACCEPTED",
        cloudRevision: outcome.revision,
      };
    }
    const classification = classifyConflict({ type: outcome.type, domain: primaryDomain(command) });
    const conflictId = crypto.randomUUID();
    const keys = entityKeys(command);
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO hybrid_ingested_commands
            (tenant_id, device_id, upload_sequence, command_id, idempotency_key, action, actor_id,
             authority_epoch, payload_hash, clock_at, committed_at, outcome, conflict_id,
             payload_json, changes_json, received_at, processed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          this.device.tenantId,
          this.device.deviceId,
          command.uploadSequence,
          command.commandId,
          command.idempotencyKey,
          command.action,
          command.actorId,
          command.authorityEpoch,
          command.payloadHash,
          command.clockAt,
          command.committedAt,
          outcome.blocked ? "BLOCKED" : "QUARANTINED",
          conflictId,
          JSON.stringify(command.payload ?? null),
          // Only the fencing token's hash is kept, as for authority epochs (migration 0049).
          JSON.stringify({
            changes: command.changes,
            fencingTokenHash: await sha256Hex(command.fencingToken),
            namespaceEpoch: command.namespaceEpoch ?? 0,
          }),
          stamp,
          stamp,
        ),
      this.conflictStatement(command, conflictId, classification, outcome.detail, stamp),
      ...keys.map((key) =>
        this.db
          .prepare(
            `INSERT INTO hybrid_held_records (tenant_id, device_id, entity_type, entity_id, upload_sequence)
             VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          )
          .bind(
            this.device.tenantId,
            this.device.deviceId,
            key.slice(0, key.indexOf("|")),
            key.slice(key.indexOf("|") + 1),
            command.uploadSequence,
          ),
      ),
      this.advance(command.uploadSequence, stamp),
      auditStatement(this.db, {
        tenantId: this.device.tenantId,
        branchId: this.device.branchId,
        actorId: `sync-device:${this.device.deviceId}`,
        deviceId: this.device.hardwareDeviceId,
        action: "HYBRID_COMMAND_HELD",
        entityId: command.commandId,
        metadata: {
          uploadSequence: command.uploadSequence,
          conflictType: outcome.type,
          severity: classification.severity,
        },
        stamp,
      }),
    ]);
    return {
      uploadSequence: command.uploadSequence,
      commandId: command.commandId,
      outcome: outcome.blocked ? "BLOCKED" : "QUARANTINED",
      conflictId,
      conflictType: outcome.type,
    };
  }

  private conflictStatement(
    command: LocalCommandSubmission,
    conflictId: string,
    classification: ReturnType<typeof classifyConflict>,
    detail: Record<string, unknown>,
    stamp: string,
  ) {
    return this.db
      .prepare(
        `INSERT INTO hybrid_sync_conflicts
          (tenant_id, id, branch_id, device_id, upload_sequence, command_id, conflict_type, domain,
           severity, resolution_class, status, detail_json, detected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
      )
      .bind(
        this.device.tenantId,
        conflictId,
        this.device.branchId,
        this.device.deviceId,
        command.uploadSequence,
        command.commandId,
        classification.type,
        classification.domain,
        classification.severity,
        classification.resolution,
        JSON.stringify({ action: command.action, actorId: command.actorId, ...detail }),
        stamp,
      );
  }

  /** Reloads a held command for a retry, as it was uploaded. */
  async heldCommand(uploadSequence: number): Promise<HeldSubmission | null> {
    const row = await this.db
      .prepare(
        `SELECT upload_sequence, command_id, idempotency_key, action, actor_id, authority_epoch,
                payload_hash, clock_at, committed_at, payload_json, changes_json, outcome
         FROM hybrid_ingested_commands WHERE tenant_id = ? AND device_id = ? AND upload_sequence = ?`,
      )
      .bind(this.device.tenantId, this.device.deviceId, uploadSequence)
      .first<{
        upload_sequence: number;
        command_id: string;
        idempotency_key: string;
        action: string;
        actor_id: string;
        authority_epoch: number;
        payload_hash: string;
        clock_at: string;
        committed_at: string;
        payload_json: string | null;
        changes_json: string | null;
        outcome: string;
      }>();
    if (!row || !["QUARANTINED", "BLOCKED"].includes(row.outcome) || row.payload_json === null)
      return null;
    const stored = JSON.parse(row.changes_json ?? "{}") as {
      changes?: FingerprintedChange[];
      fencingTokenHash?: string;
      /** Commands held before only the hash was kept. */
      fencingToken?: string;
      namespaceEpoch?: number;
    };
    const fencingTokenHash =
      stored.fencingTokenHash ??
      (stored.fencingToken ? await sha256Hex(stored.fencingToken) : undefined);
    return {
      commandId: row.command_id,
      uploadSequence: Number(row.upload_sequence),
      idempotencyKey: row.idempotency_key,
      authorityEpoch: Number(row.authority_epoch),
      // The token itself is not kept; authority is checked against its hash.
      fencingToken: "00000000-0000-4000-8000-000000000000",
      ...(fencingTokenHash ? { fencingTokenHash } : {}),
      action: row.action,
      actorId: row.actor_id,
      payload: JSON.parse(row.payload_json),
      payloadHash: row.payload_hash,
      clockAt: row.clock_at,
      committedAt: row.committed_at,
      changes: stored.changes ?? [],
      namespaceEpoch: stored.namespaceEpoch ?? 0,
    };
  }
}

/**
 * Resolves a conflict on a held command. RETRY runs the original command again under its
 * original key (it can still only count once); on success the commands that waited for it are
 * retried in order. DISMISS closes it with a reason: the command is never applied, its record is
 * kept, and the day's reconciliation will show the difference for a compensating correction
 * through the normal workflow. Both are audited and announced to the installation.
 */
export async function resolveHeldConflict(
  db: D1Database,
  actor: ServerActor,
  input: {
    conflictId: string;
    action: "RETRY" | "DISMISS";
    reason: string;
    deviceContext: (deviceId: string) => Promise<SyncDeviceContext>;
    requireInvoiceLedger: boolean;
  },
  now = new Date(),
) {
  const conflict = await db
    .prepare(
      `SELECT id, branch_id, device_id, upload_sequence, conflict_type, status
       FROM hybrid_sync_conflicts WHERE tenant_id = ? AND id = ?`,
    )
    .bind(actor.tenantId, input.conflictId)
    .first<{
      id: string;
      branch_id: string;
      device_id: string;
      upload_sequence: number | null;
      conflict_type: ConflictType;
      status: string;
    }>();
  if (!conflict) throw new SyncProtocolError(404, "CONFLICT_NOT_FOUND", "No such conflict");
  if (actor.branchScope.type === "BRANCH" && !actor.assignedBranchIds.includes(conflict.branch_id))
    throw new SyncProtocolError(404, "CONFLICT_NOT_FOUND", "No such conflict");
  if (conflict.status !== "OPEN")
    throw new SyncProtocolError(409, "CONFLICT_CLOSED", "This conflict is already resolved");
  if (conflict.upload_sequence === null)
    throw new SyncProtocolError(
      409,
      "NOT_A_COMMAND_CONFLICT",
      "Resolve this through its own workflow",
    );
  const device = await input.deviceContext(conflict.device_id);
  const service = new IngestionService(db, device, {
    requireInvoiceLedger: input.requireInvoiceLedger,
  });
  const stamp = now.toISOString();
  const close = (status: "RESOLVED" | "DISMISSED", resolution: string) =>
    db
      .prepare(
        `UPDATE hybrid_sync_conflicts SET status = ?, resolved_by = ?, resolved_at = ?, resolution = ?,
           resolution_reason = ? WHERE tenant_id = ? AND id = ? AND status = 'OPEN'`,
      )
      .bind(status, actor.id, stamp, resolution, input.reason, actor.tenantId, conflict.id);
  const audit = (action: string, metadata: Record<string, unknown>) =>
    auditStatement(db, {
      tenantId: actor.tenantId,
      branchId: conflict.branch_id,
      actorId: actor.id,
      sessionId: actor.sessionId ?? null,
      action,
      entityId: conflict.id,
      reason: input.reason,
      metadata: { uploadSequence: conflict.upload_sequence, ...metadata },
      stamp,
    });
  const announce = (result: string, uploadSequence: number) =>
    inboxStatement(db, {
      tenantId: actor.tenantId,
      deviceId: conflict.device_id,
      kind: "CONFLICT_RESOLVED",
      payload: { conflictId: conflict.id, uploadSequence, result },
      actorId: actor.id,
      stamp,
    });

  if (input.action === "DISMISS") {
    if (conflict.conflict_type === "DEPENDENCY_BLOCKED")
      throw new SyncProtocolError(
        409,
        "RESOLVE_PARENT_FIRST",
        "Resolve the command this one waits for first",
      );
    await db.batch([
      close("DISMISSED", "DISMISSED"),
      db
        .prepare(
          `UPDATE hybrid_ingested_commands SET outcome = 'DISMISSED', processed_at = ?
           WHERE tenant_id = ? AND device_id = ? AND upload_sequence = ?`,
        )
        .bind(stamp, actor.tenantId, conflict.device_id, conflict.upload_sequence),
      db
        .prepare(
          "DELETE FROM hybrid_held_records WHERE tenant_id = ? AND device_id = ? AND upload_sequence = ?",
        )
        .bind(actor.tenantId, conflict.device_id, conflict.upload_sequence),
      announce("DISMISSED", Number(conflict.upload_sequence)),
      audit("HYBRID_CONFLICT_DISMISSED", { conflictType: conflict.conflict_type }),
    ]);
    const cascade = await retryWaiting(db, actor, service, conflict.device_id, now);
    return { status: "DISMISSED" as const, cascade };
  }

  // A retry skips the dependency check that ingestion makes, so refuse it while an earlier
  // command on the same records is still held: the child must not be applied before its parent.
  const held = await service.heldCommand(Number(conflict.upload_sequence));
  if (held) {
    const waitingFor = await heldDependencies(db, device, entityKeys(held), held.uploadSequence);
    if (waitingFor.length)
      throw new SyncProtocolError(
        409,
        "RESOLVE_PARENT_FIRST",
        "Resolve the command this one waits for first",
        { waitingFor },
      );
  }
  const retried = await retryOne(
    db,
    actor,
    service,
    Number(conflict.upload_sequence),
    conflict.id,
    {
      reason: input.reason,
      overrideFence: conflict.conflict_type === "AUTHORITY_FENCED",
      now,
    },
  );
  if (retried.status !== "RESOLVED") return { status: "STILL_HELD" as const, detail: retried };
  const cascade = await retryWaiting(db, actor, service, conflict.device_id, now);
  return { status: "RESOLVED" as const, cascade };
}

async function retryOne(
  db: D1Database,
  actor: ServerActor,
  service: IngestionService,
  uploadSequence: number,
  conflictId: string,
  options: { reason: string; overrideFence: boolean; now: Date },
) {
  const command = await service.heldCommand(uploadSequence);
  if (!command) throw new SyncProtocolError(409, "NOT_HELD", "The command is no longer held");
  if (options.overrideFence) {
    // Accepting a fenced command is only safe when the online system runs the branch now.
    const device = service.device;
    const authority = await branchAuthority(db, device.tenantId, device.branchId);
    if (authority.mode !== "CLOUD")
      throw new SyncProtocolError(
        409,
        "HAND_BRANCH_BACK_FIRST",
        "Hand the branch back to the online system before accepting a fenced command",
      );
  }
  const outcome = await service.process(command, {
    mode: "retry",
    now: options.now,
    overrideFence: options.overrideFence,
  });
  const stamp = options.now.toISOString();
  if (outcome.kind === "accepted") {
    await db.batch([
      db
        .prepare(
          `UPDATE hybrid_sync_conflicts SET status = 'RESOLVED', resolved_by = ?, resolved_at = ?,
             resolution = 'RETRIED', resolution_reason = ? WHERE tenant_id = ? AND id = ? AND status = 'OPEN'`,
        )
        .bind(actor.id, stamp, options.reason, actor.tenantId, conflictId),
      inboxStatement(db, {
        tenantId: actor.tenantId,
        deviceId: service.device.deviceId,
        kind: "CONFLICT_RESOLVED",
        payload: {
          conflictId,
          uploadSequence,
          result: "ACCEPTED",
          cloudRevision: outcome.revision,
        },
        actorId: actor.id,
        stamp,
      }),
      auditStatement(db, {
        tenantId: actor.tenantId,
        branchId: service.device.branchId,
        actorId: actor.id,
        sessionId: actor.sessionId ?? null,
        action: "HYBRID_CONFLICT_RETRIED",
        entityId: conflictId,
        reason: options.reason,
        metadata: { uploadSequence, cloudRevision: outcome.revision },
        stamp,
      }),
    ]);
    return { status: "RESOLVED" as const, cloudRevision: outcome.revision };
  }
  if (outcome.kind === "retry") return { status: "RETRY_LATER" as const, code: outcome.code };
  const classification = classifyConflict({ type: outcome.type, domain: primaryDomain(command) });
  await db
    .prepare(
      `UPDATE hybrid_sync_conflicts SET conflict_type = ?, severity = ?, resolution_class = ?, detail_json = ?
       WHERE tenant_id = ? AND id = ? AND status = 'OPEN'`,
    )
    .bind(
      classification.type,
      classification.severity,
      classification.resolution,
      JSON.stringify({ action: command.action, actorId: command.actorId, ...outcome.detail }),
      actor.tenantId,
      conflictId,
    )
    .run();
  await db
    .prepare(
      `UPDATE hybrid_ingested_commands SET outcome = 'QUARANTINED'
       WHERE tenant_id = ? AND device_id = ? AND upload_sequence = ? AND outcome = 'BLOCKED'`,
    )
    .bind(actor.tenantId, service.device.deviceId, uploadSequence)
    .run();
  return { status: "HELD" as const, conflictType: outcome.type };
}

/** Retries, in order, every command that waited only for commands no longer held. */
async function retryWaiting(
  db: D1Database,
  actor: ServerActor,
  service: IngestionService,
  deviceId: string,
  now: Date,
) {
  const results: Array<{ uploadSequence: number; status: string }> = [];
  for (let round = 0; round < 500; round += 1) {
    const next = await db
      .prepare(
        `SELECT c.upload_sequence, c.conflict_id FROM hybrid_ingested_commands c
         WHERE c.tenant_id = ? AND c.device_id = ? AND c.outcome = 'BLOCKED'
           AND NOT EXISTS (SELECT 1 FROM hybrid_held_records h
             JOIN hybrid_ingested_commands p ON p.tenant_id = h.tenant_id AND p.device_id = h.device_id
               AND p.upload_sequence = h.upload_sequence
             WHERE h.tenant_id = c.tenant_id AND h.device_id = c.device_id
               AND h.upload_sequence < c.upload_sequence
               AND p.outcome IN ('QUARANTINED', 'BLOCKED')
               AND EXISTS (SELECT 1 FROM hybrid_held_records mine
                 WHERE mine.tenant_id = c.tenant_id AND mine.device_id = c.device_id
                   AND mine.upload_sequence = c.upload_sequence
                   AND mine.entity_type = h.entity_type AND mine.entity_id = h.entity_id))
           AND c.upload_sequence > ?
         ORDER BY c.upload_sequence LIMIT 1`,
      )
      .bind(actor.tenantId, deviceId, results.at(-1)?.uploadSequence ?? 0)
      .first<{ upload_sequence: number; conflict_id: string }>();
    if (!next) break;
    const outcome = await retryOne(
      db,
      actor,
      service,
      Number(next.upload_sequence),
      next.conflict_id,
      {
        reason: "Retried automatically: the command it waited for was resolved",
        overrideFence: false,
        now,
      },
    );
    results.push({ uploadSequence: Number(next.upload_sequence), status: outcome.status });
  }
  return results;
}

/**
 * A command the installation forwards while online for a record it does not own (for example a
 * marketplace order the cloud received). Applied in the cloud now, under the installation's
 * active epoch; the change reaches the till as an event. Not part of the upload sequence.
 */
export async function delegateCommand(
  db: D1Database,
  device: SyncDeviceContext,
  input: {
    commandId: string;
    idempotencyKey: string;
    authorityEpoch: number;
    fencingToken: string;
    action: string;
    actorId: string;
    payload: unknown;
    payloadHash: string;
  },
  options: { requireInvoiceLedger: boolean },
) {
  if ((await sha256Hex(commandHashInput(input.action, input.payload))) !== input.payloadHash)
    throw new SyncProtocolError(400, "PAYLOAD_HASH_MISMATCH", "Payload hash does not match");
  if (!localCommandPolicies[input.action])
    throw new SyncProtocolError(422, "NOT_ELIGIBLE", "This action cannot be delegated");
  const authority = await commandAuthority(db, device, {
    epoch: input.authorityEpoch,
    fencingToken: input.fencingToken,
    uploadSequence: MAX_SEQUENCE,
  });
  if (!authority.ok)
    throw new SyncProtocolError(
      409,
      "AUTHORITY_FENCED",
      "This installation does not hold the branch",
    );
  const owned = referencedRecords(input.payload);
  if (owned.length) {
    const mine = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM hybrid_owned_records WHERE tenant_id = ? AND device_id = ?
           AND (entity_type || '|' || entity_id) IN (SELECT value FROM json_each(CAST(? AS TEXT)))`,
      )
      .bind(
        device.tenantId,
        device.deviceId,
        JSON.stringify(owned.map((ref) => `${ref.entityType}|${ref.entityId}`)),
      )
      .first<{ n: number }>();
    if (Number(mine?.n) > 0)
      throw new SyncProtocolError(
        409,
        "RECORD_OWNED_LOCALLY",
        "Records this till owns are changed on the till and uploaded in order",
      );
  }
  const now = new Date();
  const actor = await ingestionActor(db, device, input.actorId, now.toISOString());
  if ("refused" in actor) throw new SyncProtocolError(403, actor.refused, "Staff access refused");
  const repository = new D1AuthoritativeTransactionRepository(db, {
    requireInvoiceLedger: options.requireInvoiceLedger,
  });
  try {
    const result = await repository.commitMutation({
      actor,
      action: input.action,
      payload: input.payload,
      idempotencyKey: cloudIdempotencyKey(device.deviceId, input.idempotencyKey),
      requestHash: input.payloadHash,
      correlationId: input.commandId,
      deviceId: device.hardwareDeviceId,
      validateTransition: (before, after) => {
        authorise(actor, device, before, input.action, input.payload);
        assertMutationScope(before, after, actor);
      },
      hybridWriter: {
        deviceId: device.deviceId,
        branchId: device.branchId,
        epoch: input.authorityEpoch,
        uploadSequence: MAX_SEQUENCE,
      },
    });
    return { revision: result.revision, duplicate: result.duplicate, orderId: result.orderId };
  } catch (error) {
    if (error instanceof ServerOperationError)
      throw new SyncProtocolError(error.status, error.code, error.message);
    if (error instanceof SerametHttpError)
      throw new SyncProtocolError(error.status, "REQUEST_REFUSED", error.message);
    throw error;
  }
}
