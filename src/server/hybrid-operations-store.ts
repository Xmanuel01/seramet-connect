import type { ServerActor } from "@/lib/seramet-auth";
import type { D1Database } from "@/server/database/d1";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import { compareDaySummaries, summariseBranchDay, type DaySummary } from "@/hybrid/reconciliation";
import { classifyConflict } from "@/hybrid/conflict-policy";
import {
  auditStatement,
  SyncProtocolError,
  type SyncDeviceContext,
} from "@/server/hybrid-sync-store";
import { branchAuthority, inboxStatement } from "@/server/hybrid-authority-store";
import { parseMajorAmount } from "@/payments/money";
import { remoteCommandLimits, type RemoteCommandKind } from "@/hybrid/remote-commands";

/**
 * Hybrid Phase 4 operations around ingestion (docs/hybrid/phase-4/): offline payment reference
 * verification, the device inbox, day reconciliation, branch freshness and closing blockers.
 */

// ---------------------------------------------------------------- payment references

type ReferenceInput = {
  id: string;
  invoiceId: string;
  paymentMethodId: string;
  category: string;
  reference: string;
  amountMinor: number;
  currency: string;
  recordedBy: string;
  recordedAt: string;
};

type Evidence = { source: string; id: string; amountMinor: number };
type ReferenceScope = {
  branchId: string;
  paymentMethodId: string;
  reference: string;
  currency: string;
};

/** Evidence must be attributable to the same branch, currency and configured payment account.
 * A generic bank line or a manually confirmed POS transaction is not M-Pesa evidence.
 */
async function evidenceFor(
  db: D1Database,
  tenantId: string,
  scope: ReferenceScope,
): Promise<Evidence[]> {
  const method = await db
    .prepare(
      `SELECT provider_connection_id, settlement_account_id, clearing_account_id
       FROM payment_methods WHERE tenant_id=? AND id=? AND active=1`,
    )
    .bind(tenantId, scope.paymentMethodId)
    .first<{
      provider_connection_id: string | null;
      settlement_account_id: string | null;
      clearing_account_id: string | null;
    }>();
  if (!method) return [];
  const connectionId = method.provider_connection_id;
  if (connectionId) {
    const connection = await db
      .prepare("SELECT branch_id FROM provider_connections WHERE tenant_id=? AND id=?")
      .bind(tenantId, connectionId)
      .first<{ branch_id: string | null }>();
    if (connection?.branch_id !== scope.branchId) return [];
  }
  const rows = await db
    .prepare(
      `SELECT entity_type, entity_id, payload_json FROM authoritative_records
       WHERE tenant_id = ? AND branch_id = ?
         AND entity_type IN ('state:externalTransactions', 'payments:transactions', 'payments:bankTransactions')
         AND (UPPER(COALESCE(json_extract(payload_json, '$.reference'), '')) = ?
           OR UPPER(COALESCE(json_extract(payload_json, '$.receiptNumber'), '')) = ?
           OR UPPER(COALESCE(json_extract(payload_json, '$.providerTransactionId'), '')) = ?)
       LIMIT 101`,
    )
    .bind(tenantId, scope.branchId, scope.reference, scope.reference, scope.reference)
    .all<{ entity_type: string; entity_id: string; payload_json: string }>();
  // Do not silently ignore an ambiguous/truncated result set.
  if ((rows.results ?? []).length > 100) return [];
  const evidence: Evidence[] = [];
  for (const row of rows.results ?? []) {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (payload["currency"] !== scope.currency) continue;
    let amountMinor: number;
    if (row.entity_type === "payments:transactions") {
      // A linked wallet must allocate the original provider-confirmed collection, not create
      // a second collection from a statement or a manually typed receipt.
      if (payload["direction"] !== "COLLECTION") continue;
      if (!connectionId || payload["providerConnectionId"] !== connectionId) return [];
      const metadata = payload["metadata"] as Record<string, unknown> | undefined;
      if (
        payload["status"] !== "CONFIRMED" ||
        payload["paymentMethodId"] !== scope.paymentMethodId ||
        String(payload["providerTransactionId"] ?? "").toUpperCase() !== scope.reference ||
        metadata?.["directPayment"] !== true ||
        Number(payload["unallocatedAmountMinor"]) !== Number(payload["amountMinor"])
      )
        return [];
      const allocated = await db
        .prepare(
          "SELECT id FROM payment_allocations WHERE tenant_id=? AND payment_transaction_id=? LIMIT 1",
        )
        .bind(tenantId, row.entity_id)
        .first();
      if (allocated) return [];
      amountMinor = Number(payload["amountMinor"]);
    } else if (row.entity_type === "state:externalTransactions") {
      const metadata = payload["providerMetadata"] as Record<string, unknown> | undefined;
      if (
        payload["direction"] !== "INBOUND" ||
        payload["reconciliationStatus"] !== "UNMATCHED" ||
        !connectionId ||
        metadata?.["providerConnectionId"] !== connectionId
      )
        continue;
      try {
        amountMinor = parseMajorAmount(String(payload["amount"]), scope.currency);
      } catch {
        continue;
      }
    } else {
      if (payload["status"] !== "IMPORTED" && payload["status"] !== "UNMATCHED") continue;
      if (connectionId) {
        if (payload["providerConnectionId"] !== connectionId) continue;
      } else if (
        !payload["accountId"] ||
        ![method.settlement_account_id, method.clearing_account_id].includes(
          String(payload["accountId"]),
        )
      )
        continue;
      amountMinor = Number(payload["amountMinor"]);
    }
    if (Number.isSafeInteger(amountMinor) && amountMinor > 0)
      evidence.push({ source: row.entity_type, id: row.entity_id, amountMinor });
  }
  // A statement alone is not sufficient for a connected wallet; wait for its confirmed
  // collection (from an authenticated callback or provider recovery).
  if (connectionId && !evidence.some((row) => row.source === "payments:transactions")) return [];
  return evidence;
}

/**
 * Stores references a till recorded offline and verifies those the cloud has provider evidence
 * for. One reference per payment method across the restaurant: a second use of the same code
 * (on any till) is held as a conflict, never accepted twice.
 */
export async function uploadPaymentReferences(
  db: D1Database,
  device: SyncDeviceContext,
  references: ReferenceInput[],
  now = new Date(),
) {
  const stamp = now.toISOString();
  const results: Array<{ id: string; status: string; conflictId?: string }> = [];
  for (const reference of references) {
    const existing = await db
      .prepare(
        `SELECT id, device_id, branch_id, invoice_id, payment_method_id, reference_normalized, amount_minor, currency, status FROM hybrid_payment_references
         WHERE tenant_id = ? AND (id = ? OR (payment_method_id = ? AND reference_normalized = ?))`,
      )
      .bind(device.tenantId, reference.id, reference.paymentMethodId, reference.reference)
      .all<{
        id: string;
        device_id: string;
        branch_id: string;
        invoice_id: string;
        payment_method_id: string;
        reference_normalized: string;
        currency: string;
        amount_minor: number;
        status: string;
      }>();
    const same = (existing.results ?? []).find((row) => row.id === reference.id);
    if (same) {
      if (
        same.device_id !== device.deviceId ||
        same.branch_id !== device.branchId ||
        same.invoice_id !== reference.invoiceId ||
        same.payment_method_id !== reference.paymentMethodId ||
        same.reference_normalized !== reference.reference ||
        same.currency !== reference.currency ||
        Number(same.amount_minor) !== reference.amountMinor
      )
        throw new SyncProtocolError(
          409,
          "REFERENCE_REPLAY_MISMATCH",
          "Payment reference identity was reused with different details",
        );
      results.push({ id: reference.id, status: same.status });
      continue;
    }
    const clash = (existing.results ?? [])[0];
    if (clash) {
      const classification = classifyConflict({ type: "PAYMENT_REFERENCE", domain: "PAYMENTS" });
      // A clashing reference is never stored, so a re-upload (a retry after a timeout) finds
      // the conflict it already opened instead of opening another.
      const open = await db
        .prepare(
          `SELECT id FROM hybrid_sync_conflicts
           WHERE tenant_id = ? AND conflict_type = ? AND status = 'OPEN'
             AND json_extract(detail_json, '$.referenceId') = ?
           LIMIT 1`,
        )
        .bind(device.tenantId, classification.type, reference.id)
        .first<{ id: string }>();
      if (open) {
        results.push({ id: reference.id, status: "CONFLICT", conflictId: open.id });
        continue;
      }
      const conflictId = crypto.randomUUID();
      await db.batch([
        db
          .prepare(
            `INSERT INTO hybrid_sync_conflicts
              (tenant_id, id, branch_id, device_id, conflict_type, domain, severity, resolution_class,
               status, detail_json, detected_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
          )
          .bind(
            device.tenantId,
            conflictId,
            device.branchId,
            device.deviceId,
            classification.type,
            classification.domain,
            classification.severity,
            classification.resolution,
            JSON.stringify({
              code: "REFERENCE_ALREADY_USED",
              referenceId: reference.id,
              invoiceId: reference.invoiceId,
              firstUseId: clash.id,
              firstUseInvoiceId: clash.invoice_id,
              amountMinor: reference.amountMinor,
            }),
            stamp,
          ),
      ]);
      results.push({ id: reference.id, status: "CONFLICT", conflictId });
      continue;
    }
    await db
      .prepare(
        `INSERT INTO hybrid_payment_references
          (tenant_id, id, device_id, branch_id, invoice_id, payment_method_id, category,
           reference_normalized, amount_minor, currency, recorded_by, recorded_at, status, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNVERIFIED', ?)`,
      )
      .bind(
        device.tenantId,
        reference.id,
        device.deviceId,
        device.branchId,
        reference.invoiceId,
        reference.paymentMethodId,
        reference.category,
        reference.reference,
        reference.amountMinor,
        reference.currency,
        reference.recordedBy,
        reference.recordedAt,
        stamp,
      )
      .run();
    results.push({ id: reference.id, status: "UNVERIFIED" });
  }
  const verified = await verifyPendingReferences(db, device, now);
  return {
    results: results.map((row) => {
      const decided = verified.find((entry) => entry.id === row.id);
      return decided ? { ...row, status: decided.status } : row;
    }),
  };
}

/** Matches this installation's unverified references against provider evidence. */
export async function verifyPendingReferences(
  db: D1Database,
  device: SyncDeviceContext,
  now = new Date(),
) {
  const pending = await db
    .prepare(
      `SELECT id, invoice_id, payment_method_id, reference_normalized, amount_minor, currency
       FROM hybrid_payment_references WHERE tenant_id = ? AND device_id = ? AND branch_id = ? AND status = 'UNVERIFIED'
       ORDER BY received_at LIMIT 100`,
    )
    .bind(device.tenantId, device.deviceId, device.branchId)
    .all<{
      id: string;
      currency: string;
      invoice_id: string;
      payment_method_id: string;
      reference_normalized: string;
      amount_minor: number;
    }>();
  const decided: Array<{ id: string; status: string }> = [];
  const stamp = now.toISOString();
  for (const row of pending.results ?? []) {
    if (!db.transaction) throw new Error("Payment verification requires transactional storage");
    const verified = await db.transaction(async (tx) => {
      const evidence = await evidenceFor(tx, device.tenantId, {
        branchId: device.branchId,
        paymentMethodId: row.payment_method_id,
        reference: row.reference_normalized,
        currency: row.currency,
      });
      const exact = evidence.filter((entry) => entry.amountMinor === Number(row.amount_minor));
      if (exact.length === 0 || exact.length !== evidence.length) return false;
      // More than one row in the same source is ambiguous, even when amounts agree.
      if (new Set(exact.map((entry) => entry.source)).size !== exact.length) return false;
      const match = exact.find((row) => row.source === "payments:transactions") ?? exact[0]!;
      // Provider evidence settles one reference only, including across payment methods.
      const used = await tx
        .prepare(
          `SELECT id FROM hybrid_payment_references
           WHERE tenant_id = ? AND status = 'VERIFIED' AND id <> ?
             AND (reference_normalized = ? OR (${exact.map(() => "(matched_source = ? AND matched_id = ?)").join(" OR ")}))
           LIMIT 1`,
        )
        .bind(
          device.tenantId,
          row.id,
          row.reference_normalized,
          ...exact.flatMap((entry) => [entry.source, entry.id]),
        )
        .first<{ id: string }>();
      if (used) return false;
      const changed = await tx
        .prepare(
          `UPDATE hybrid_payment_references SET status = 'VERIFIED', matched_source = ?, matched_id = ?,
           verified_by = 'provider-evidence', verified_at = ?
         WHERE tenant_id = ? AND id = ? AND status = 'UNVERIFIED'`,
        )
        .bind(match.source, match.id, stamp, device.tenantId, row.id)
        .run();
      if (changed.meta?.changes !== 1) return false;
      await inboxStatement(tx, {
        tenantId: device.tenantId,
        deviceId: device.deviceId,
        kind: "PAYMENT_REFERENCE_VERIFIED",
        payload: {
          referenceId: row.id,
          invoiceId: row.invoice_id,
          paymentMethodId: row.payment_method_id,
          amountMinor: Number(row.amount_minor),
          reference: row.reference_normalized,
          evidence: match.source,
          evidenceId: match.id,
        },
        actorId: "provider-evidence",
        stamp,
      }).run();
      return true;
    });
    if (verified) decided.push({ id: row.id, status: "VERIFIED" });
  }
  return decided;
}

/** A manager's decision on a reference the provider evidence did not settle. */
export async function decidePaymentReference(
  db: D1Database,
  actor: ServerActor,
  input: { id: string; decision: "VERIFY" | "REJECT"; reason: string },
  now = new Date(),
) {
  const row = await db
    .prepare(
      `SELECT id, device_id, branch_id, invoice_id, payment_method_id, reference_normalized,
              amount_minor, status FROM hybrid_payment_references WHERE tenant_id = ? AND id = ?`,
    )
    .bind(actor.tenantId, input.id)
    .first<{
      id: string;
      device_id: string;
      branch_id: string;
      invoice_id: string;
      payment_method_id: string;
      reference_normalized: string;
      amount_minor: number;
      status: string;
    }>();
  if (
    !row ||
    (actor.branchScope.type === "BRANCH" && !actor.assignedBranchIds.includes(row.branch_id))
  )
    throw new SyncProtocolError(404, "REFERENCE_NOT_FOUND", "No such payment reference");
  if (row.status !== "UNVERIFIED")
    throw new SyncProtocolError(409, "REFERENCE_DECIDED", "This reference was already decided");
  if (input.decision === "VERIFY")
    throw new SyncProtocolError(
      409,
      "PROVIDER_EVIDENCE_REQUIRED",
      "Import matching provider evidence before verifying this payment",
    );
  const status = "REJECTED";
  const stamp = now.toISOString();
  if (!db.transaction) throw new Error("Payment review requires transactional storage");
  await db.transaction(async (tx) => {
    const result = await tx
      .prepare(
        `UPDATE hybrid_payment_references SET status = ?, matched_source = 'MANUAL_REVIEW',
           verified_by = ?, verified_at = ?, decision_reason = ?
         WHERE tenant_id = ? AND id = ? AND status = 'UNVERIFIED'`,
      )
      .bind(status, actor.id, stamp, input.reason, actor.tenantId, row.id)
      .run();
    if (result.meta?.changes !== 1)
      throw new SyncProtocolError(409, "REFERENCE_DECIDED", "This reference was already decided");
    await inboxStatement(tx, {
      tenantId: actor.tenantId,
      deviceId: row.device_id,
      kind: "PAYMENT_REFERENCE_REJECTED",
      payload: {
        referenceId: row.id,
        invoiceId: row.invoice_id,
        paymentMethodId: row.payment_method_id,
        amountMinor: Number(row.amount_minor),
        reference: row.reference_normalized,
        evidence: "MANUAL_REVIEW",
      },
      actorId: actor.id,
      stamp,
    }).run();
    await auditStatement(tx, {
      tenantId: actor.tenantId,
      branchId: row.branch_id,
      actorId: actor.id,
      sessionId: actor.sessionId ?? null,
      action: `HYBRID_PAYMENT_REFERENCE_${status}`,
      entityId: row.id,
      reason: input.reason,
      metadata: { invoiceId: row.invoice_id, amountMinor: Number(row.amount_minor) },
      stamp,
    }).run();
  });
  return { id: row.id, status };
}

// ---------------------------------------------------------------- inbox

export async function readInbox(db: D1Database, device: SyncDeviceContext, limit: number) {
  const rows = await db
    .prepare(
      `SELECT id, sequence, kind, payload_json, created_at, expires_at FROM hybrid_device_inbox
       WHERE tenant_id = ? AND device_id = ? AND status = 'PENDING'
       ORDER BY sequence LIMIT CAST(? AS INTEGER)`,
    )
    .bind(device.tenantId, device.deviceId, limit)
    .all<{
      id: string;
      sequence: number;
      kind: string;
      payload_json: string;
      created_at: string;
      expires_at: string | null;
    }>();
  return (rows.results ?? []).map((row) => ({
    id: row.id,
    sequence: Number(row.sequence),
    kind: row.kind,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    createdAt: row.created_at,
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
  }));
}

export async function acknowledgeInbox(
  db: D1Database,
  device: SyncDeviceContext,
  items: Array<{
    id: string;
    result: "APPLIED" | "FAILED";
    code?: string;
    detail?: Record<string, unknown>;
  }>,
  now = new Date(),
) {
  const stamp = now.toISOString();
  await db.batch(
    items.map((item) =>
      db
        .prepare(
          `UPDATE hybrid_device_inbox SET status = ?, applied_at = ?, result_code = ?,
             result_detail_json = ?
           WHERE tenant_id = ? AND device_id = ? AND id = ? AND status = 'PENDING'`,
        )
        .bind(
          item.result,
          stamp,
          item.code ?? null,
          item.detail ? JSON.stringify(item.detail) : null,
          device.tenantId,
          device.deviceId,
          item.id,
        ),
    ),
  );
  return { acknowledged: items.length };
}

// ---------------------------------------------------------------- remote management (Phase 5)

/**
 * Queues a remote management command for one of the branch's hubs. The device must be an active
 * installation of that branch in the manager's own restaurant; the inbox row is the durable
 * record of who asked, why, when, and (after the hub answers) what happened.
 */
export async function issueRemoteCommand(
  db: D1Database,
  actor: ServerActor,
  input: {
    branchId: string;
    deviceId: string;
    kind: RemoteCommandKind;
    reason: string;
    ttlMinutes?: number;
    terminalId?: string;
  },
  now = new Date(),
) {
  const device = await db
    .prepare(`SELECT id, branch_id, status FROM sync_devices WHERE tenant_id = ? AND id = ?`)
    .bind(actor.tenantId, input.deviceId)
    .first<{ id: string; branch_id: string; status: string }>();
  if (!device || device.branch_id !== input.branchId)
    throw new SyncProtocolError(404, "DEVICE_NOT_IN_BRANCH", "No such installation in this branch");
  if (device.status !== "ACTIVE")
    throw new SyncProtocolError(409, "DEVICE_NOT_ACTIVE", "This installation is not active");
  const id = crypto.randomUUID();
  const stamp = now.toISOString();
  const expiresAt = new Date(
    now.getTime() + (input.ttlMinutes ?? remoteCommandLimits.defaultTtlMinutes) * 60_000,
  ).toISOString();
  await inboxStatement(db, {
    tenantId: actor.tenantId,
    deviceId: input.deviceId,
    kind: input.kind,
    payload: {
      reason: input.reason,
      requestedBy: actor.id,
      ...(input.terminalId ? { terminalId: input.terminalId } : {}),
    },
    actorId: actor.id,
    stamp,
    id,
    expiresAt,
  }).run();
  return { id, kind: input.kind, deviceId: input.deviceId, expiresAt, status: "PENDING" as const };
}

/** The branch's recent remote commands and their acknowledgements, newest first. */
export async function listRemoteCommands(
  db: D1Database,
  tenantId: string,
  branchId: string,
  limit: number,
) {
  const rows = await db
    .prepare(
      `SELECT i.id, i.device_id, i.kind, i.status, i.created_by, i.created_at, i.applied_at,
              i.result_code, i.result_detail_json, i.expires_at, i.payload_json
       FROM hybrid_device_inbox i
       JOIN sync_devices d ON d.tenant_id = i.tenant_id AND d.id = i.device_id
       WHERE i.tenant_id = ? AND d.branch_id = ? AND i.kind LIKE 'REMOTE_%'
       ORDER BY i.created_at DESC LIMIT CAST(? AS INTEGER)`,
    )
    .bind(tenantId, branchId, limit)
    .all<{
      id: string;
      device_id: string;
      kind: string;
      status: string;
      created_by: string;
      created_at: string;
      applied_at: string | null;
      result_code: string | null;
      result_detail_json: string | null;
      expires_at: string | null;
      payload_json: string;
    }>();
  return (rows.results ?? []).map((row) => ({
    id: row.id,
    deviceId: row.device_id,
    kind: row.kind,
    status: row.status,
    reason: String((JSON.parse(row.payload_json) as Record<string, unknown>)["reason"] ?? ""),
    requestedBy: row.created_by,
    requestedAt: row.created_at,
    expiresAt: row.expires_at,
    acknowledgedAt: row.applied_at,
    resultCode: row.result_code,
    result: row.result_detail_json ? (JSON.parse(row.result_detail_json) as unknown) : null,
  }));
}

// ---------------------------------------------------------------- reconciliation

async function heldCount(db: D1Database, tenantId: string, deviceId: string) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM hybrid_ingested_commands
       WHERE tenant_id = ? AND device_id = ? AND outcome IN ('QUARANTINED', 'BLOCKED')`,
    )
    .bind(tenantId, deviceId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/**
 * Compares the till's summary of a business day with the cloud's own, stores the run and
 * returns the findings. Reads the restaurant's transaction state once; called on demand (after
 * an upload has caught up and at closing), never on a timer.
 */
export async function reconcileDay(
  db: D1Database,
  device: SyncDeviceContext,
  input: {
    businessDate: string;
    summary: DaySummary;
    pendingCommands: number;
    unverifiedReferences: number;
  },
  options: { requireInvoiceLedger: boolean },
  now = new Date(),
) {
  if (
    input.summary.branchId !== device.branchId ||
    input.summary.businessDate !== input.businessDate
  )
    throw new SyncProtocolError(400, "SUMMARY_SCOPE", "The summary must be of this branch and day");
  const repository = new D1AuthoritativeTransactionRepository(db, options);
  const state = await repository.loadState(device.tenantId);
  const cloud = summariseBranchDay(state, {
    branchId: device.branchId,
    businessDate: input.businessDate,
  });
  const held = await heldCount(db, device.tenantId, device.deviceId);
  const unverified = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM hybrid_payment_references
       WHERE tenant_id = ? AND branch_id = ? AND status = 'UNVERIFIED'
         AND invoice_id IN (SELECT value FROM json_each(CAST(? AS TEXT)))`,
    )
    .bind(device.tenantId, device.branchId, JSON.stringify(input.summary.ids.invoices))
    .first<{ n: number }>();
  const pending = Math.max(input.pendingCommands, 0);
  const comparison = compareDaySummaries(input.summary, cloud, {
    pending,
    held,
    unverified: Math.max(Number(unverified?.n ?? 0), input.unverifiedReferences),
  });
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO hybrid_reconciliation_runs
        (tenant_id, id, branch_id, device_id, business_date, status, pending_commands, held_commands,
         unverified_references, local_summary_json, cloud_summary_json, discrepancies_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      device.tenantId,
      id,
      device.branchId,
      device.deviceId,
      input.businessDate,
      comparison.status,
      pending,
      held,
      Math.max(Number(unverified?.n ?? 0), input.unverifiedReferences),
      JSON.stringify(input.summary),
      JSON.stringify(cloud),
      JSON.stringify(comparison.discrepancies),
      now.toISOString(),
    )
    .run();
  return { id, ...comparison, cloud };
}

// ---------------------------------------------------------------- freshness and closing

/** Bounded alert thresholds; overridable per environment, never business policy. */
export function freshnessThresholds(env: {
  HYBRID_SYNC_STALE_SECONDS?: string;
  HYBRID_SYNC_OFFLINE_SECONDS?: string;
  HYBRID_SYNC_PENDING_ALERT?: string;
}) {
  const bounded = (raw: string | undefined, fallback: number, min: number, max: number) => {
    const value = raw === undefined ? fallback : Number(raw);
    return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
  };
  return {
    staleSeconds: bounded(env.HYBRID_SYNC_STALE_SECONDS, 120, 30, 3_600),
    offlineSeconds: bounded(env.HYBRID_SYNC_OFFLINE_SECONDS, 900, 60, 86_400),
    pendingAlert: bounded(env.HYBRID_SYNC_PENDING_ALERT, 50, 1, 100_000),
  };
}

/**
 * What a remote manager needs to know before trusting the cloud's figures for a branch: when
 * each till last reached the cloud, how much it still holds, what waits for review, and whether
 * the latest reconciliation balanced. Nothing is reported as live that is not.
 */
export async function branchSyncStatus(
  db: D1Database,
  tenantId: string,
  branchId: string,
  thresholds: ReturnType<typeof freshnessThresholds>,
  now = new Date(),
) {
  const authority = await branchAuthority(db, tenantId, branchId);
  const devices = await db
    .prepare(
      `SELECT d.id, d.status, d.checkpoint_sequence, d.ingest_sequence, d.reported_pending,
              d.reported_at, d.last_seen_at, d.last_ingest_at, d.checkpoint_at,
              COALESCE(rm.event_sequence, 0) AS head,
              (SELECT COUNT(*) FROM hybrid_ingested_commands c WHERE c.tenant_id = d.tenant_id
                 AND c.device_id = d.id AND c.outcome IN ('QUARANTINED', 'BLOCKED')) AS held,
              (SELECT COUNT(*) FROM hybrid_payment_references r WHERE r.tenant_id = d.tenant_id
                 AND r.device_id = d.id AND r.status = 'UNVERIFIED') AS unverified,
              (SELECT COUNT(*) FROM domain_events e WHERE e.tenant_id = d.tenant_id
                 AND e.sequence > d.checkpoint_sequence AND (e.branch_id = d.branch_id OR e.branch_id IS NULL)
                 AND e.aggregate_type = 'pos.order' AND e.event_type = 'pos.order.created') AS undelivered_orders
       FROM sync_devices d LEFT JOIN tenant_state_read_models rm ON rm.tenant_id = d.tenant_id
       WHERE d.tenant_id = ? AND d.branch_id = ? AND d.status = 'ACTIVE' ORDER BY d.id`,
    )
    .bind(tenantId, branchId)
    .all<{
      id: string;
      status: string;
      checkpoint_sequence: number;
      ingest_sequence: number;
      reported_pending: number;
      reported_at: string | null;
      last_seen_at: string | null;
      last_ingest_at: string | null;
      checkpoint_at: string | null;
      head: number;
      held: number;
      unverified: number;
      undelivered_orders: number;
    }>();
  const conflicts = await db
    .prepare(
      `SELECT severity, COUNT(*) AS n FROM hybrid_sync_conflicts
       WHERE tenant_id = ? AND branch_id = ? AND status = 'OPEN' GROUP BY severity`,
    )
    .bind(tenantId, branchId)
    .all<{ severity: string; n: number }>();
  const latestRun = await db
    .prepare(
      `SELECT business_date, status, created_at FROM hybrid_reconciliation_runs
       WHERE tenant_id = ? AND branch_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(tenantId, branchId)
    .first<{ business_date: string; status: string; created_at: string }>();
  const age = (value: string | null) =>
    value ? Math.max(0, Math.round((now.getTime() - Date.parse(value)) / 1000)) : null;
  const deviceRows = (devices.results ?? []).map((row) => {
    const seenAgo = age(row.last_seen_at);
    const connectivity =
      seenAgo === null
        ? "NEVER_CONNECTED"
        : seenAgo <= thresholds.staleSeconds
          ? "ONLINE"
          : seenAgo <= thresholds.offlineSeconds
            ? "STALE"
            : "OFFLINE";
    const pending = Number(row.reported_pending ?? 0);
    return {
      deviceId: row.id,
      connectivity,
      lastSeenAt: row.last_seen_at,
      lastSeenSecondsAgo: seenAgo,
      lastUploadAt: row.last_ingest_at,
      // What the till last told us it still had to upload; while it is offline this is a lower
      // bound, reported with its own time so it is never mistaken for live.
      pendingUpload: { count: pending, reportedAt: row.reported_at },
      inboundLag: Math.max(0, Number(row.head) - Number(row.checkpoint_sequence)),
      undeliveredOrders: Number(row.undelivered_orders ?? 0),
      heldForReview: Number(row.held ?? 0),
      unverifiedPaymentReferences: Number(row.unverified ?? 0),
      alerts: [
        ...(connectivity === "OFFLINE" ? ["TILL_OFFLINE"] : []),
        ...(pending >= thresholds.pendingAlert ? ["UPLOAD_BACKLOG"] : []),
        ...(Number(row.held) > 0 ? ["COMMANDS_HELD_FOR_REVIEW"] : []),
        ...(Number(row.undelivered_orders) > 0 && connectivity !== "ONLINE"
          ? ["ORDERS_NOT_DELIVERED_TO_TILL"]
          : []),
      ],
    };
  });
  const openConflicts = Object.fromEntries(
    (conflicts.results ?? []).map((row) => [row.severity, Number(row.n)]),
  );
  const incompleteReasons = [
    ...(deviceRows.some((row) => row.pendingUpload.count > 0)
      ? ["TRANSACTIONS_PENDING_UPLOAD"]
      : []),
    ...(deviceRows.some((row) => row.connectivity !== "ONLINE") && authority.mode === "LOCAL"
      ? ["TILL_NOT_CONNECTED"]
      : []),
    ...(Object.keys(openConflicts).length ? ["CONFLICTS_OPEN"] : []),
    ...(deviceRows.some((row) => row.unverifiedPaymentReferences > 0)
      ? ["PAYMENTS_UNVERIFIED"]
      : []),
    ...(latestRun && latestRun.status !== "BALANCED" ? ["LAST_RECONCILIATION_NOT_BALANCED"] : []),
  ];
  return {
    branchId,
    generatedAt: now.toISOString(),
    authority,
    devices: deviceRows,
    openConflicts,
    latestReconciliation: latestRun
      ? {
          businessDate: latestRun.business_date,
          status: latestRun.status,
          at: latestRun.created_at,
        }
      : null,
    reporting: {
      complete: incompleteReasons.length === 0,
      reasons: incompleteReasons,
      dataAsOf:
        deviceRows
          .map((row) => row.lastUploadAt)
          .filter((value): value is string => !!value)
          .sort()[0] ?? null,
    },
  };
}

/**
 * Why the cloud may not finalise a branch's business day yet: transactions still on a till,
 * commands or payment references held for review, or no balanced reconciliation for the day.
 * Empty when the branch has no installation (every cloud-only restaurant): closing is unchanged.
 */
export async function hybridClosingBlockers(
  db: D1Database,
  tenantId: string,
  branchId: string,
  businessDate: string,
) {
  const devices = await db
    .prepare(
      `SELECT d.id, d.reported_pending,
              (SELECT COUNT(*) FROM hybrid_ingested_commands c WHERE c.tenant_id = d.tenant_id
                 AND c.device_id = d.id AND c.outcome IN ('QUARANTINED', 'BLOCKED')) AS held,
              (SELECT COUNT(*) FROM hybrid_payment_references r WHERE r.tenant_id = d.tenant_id
                 AND r.device_id = d.id AND r.status = 'UNVERIFIED') AS unverified,
              (SELECT status FROM hybrid_reconciliation_runs h WHERE h.tenant_id = d.tenant_id
                 AND h.device_id = d.id AND h.business_date = ? ORDER BY h.created_at DESC LIMIT 1) AS reconciliation
       FROM sync_devices d WHERE d.tenant_id = ? AND d.branch_id = ? AND d.status = 'ACTIVE'
         AND EXISTS (SELECT 1 FROM hybrid_authority_epochs e WHERE e.tenant_id = d.tenant_id
           AND e.device_id = d.id)`,
    )
    .bind(businessDate, tenantId, branchId)
    .all<{
      id: string;
      reported_pending: number;
      held: number;
      unverified: number;
      reconciliation: string | null;
    }>();
  const blockers: Array<{ deviceId: string; code: string; count?: number }> = [];
  for (const row of devices.results ?? []) {
    if (Number(row.reported_pending) > 0)
      blockers.push({
        deviceId: row.id,
        code: "TRANSACTIONS_PENDING_UPLOAD",
        count: Number(row.reported_pending),
      });
    if (Number(row.held) > 0)
      blockers.push({
        deviceId: row.id,
        code: "COMMANDS_HELD_FOR_REVIEW",
        count: Number(row.held),
      });
    if (Number(row.unverified) > 0)
      blockers.push({
        deviceId: row.id,
        code: "PAYMENTS_UNVERIFIED",
        count: Number(row.unverified),
      });
    if (row.reconciliation !== "BALANCED")
      blockers.push({
        deviceId: row.id,
        code: row.reconciliation ? "RECONCILIATION_NOT_BALANCED" : "NOT_RECONCILED",
      });
  }
  return blockers;
}

/** Open conflicts for a manager's branches, newest first, bounded. */
export async function listConflicts(
  db: D1Database,
  actor: ServerActor,
  input: { status: "OPEN" | "RESOLVED" | "DISMISSED"; branchId?: string; limit: number },
) {
  const branches =
    actor.branchScope.type === "BRANCH"
      ? actor.assignedBranchIds
      : input.branchId
        ? [input.branchId]
        : null;
  const filter = input.branchId ? [input.branchId] : branches;
  const rows = await db
    .prepare(
      `SELECT id, branch_id, device_id, upload_sequence, command_id, conflict_type, domain, severity,
              resolution_class, status, detail_json, detected_at, resolved_by, resolved_at, resolution,
              resolution_reason
       FROM hybrid_sync_conflicts WHERE tenant_id = ? AND status = ?
         ${filter ? "AND branch_id IN (SELECT value FROM json_each(CAST(? AS TEXT)))" : ""}
       ORDER BY detected_at DESC LIMIT CAST(? AS INTEGER)`,
    )
    .bind(
      ...[actor.tenantId, input.status, ...(filter ? [JSON.stringify(filter)] : []), input.limit],
    )
    .all<Record<string, unknown>>();
  return (rows.results ?? [])
    .filter(
      (row) =>
        actor.branchScope.type !== "BRANCH" ||
        actor.assignedBranchIds.includes(String(row["branch_id"])),
    )
    .map((row) => ({
      id: row["id"],
      branchId: row["branch_id"],
      deviceId: row["device_id"],
      uploadSequence: row["upload_sequence"],
      commandId: row["command_id"],
      type: row["conflict_type"],
      domain: row["domain"],
      severity: row["severity"],
      resolution: row["resolution_class"],
      status: row["status"],
      detail: JSON.parse(String(row["detail_json"])),
      detectedAt: row["detected_at"],
      resolvedBy: row["resolved_by"],
      resolvedAt: row["resolved_at"],
      outcome: row["resolution"],
      reason: row["resolution_reason"],
    }));
}
