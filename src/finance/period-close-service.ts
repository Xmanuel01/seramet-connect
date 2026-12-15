import { authorizeBranchRead, SerametHttpError, type ServerActor } from "@/lib/seramet-auth";
import { FinancialLedgerService } from "@/finance/financial-ledger-service";
import { permissions } from "@/platform/permissions";
import { authoritativeBusinessDate } from "@/server/business-date";
import type { D1Database } from "@/server/database/d1";

/** Ledger findings that mean the month's figures are wrong, not merely worth a look. */
const BLOCKING_LEDGER_ISSUES = new Set([
  "IMBALANCED_POSTED_JOURNALS",
  "POSTED_JOURNAL_WITHOUT_LINES",
  "BALANCE_SHEET_DIFFERENCE",
  "SETTLED_SALES_NOT_IN_GL",
  "SUPPLIER_BILLS_MISSING_GL",
]);

export type MonthCloseCheck = {
  code: string;
  blocking: boolean;
  message: string;
  dates?: string[];
};

export type MonthCloseRecord = {
  status: "CLOSED" | "REOPENED";
  closedBy: string;
  closedAt: string;
  reopenedBy: string | null;
  reopenedAt: string | null;
  reopenReason: string | null;
  snapshot: MonthCloseSnapshot;
  history: Array<{ action: "CLOSED" | "REOPENED"; by: string; at: string; reason?: string }>;
};

export type MonthCloseSnapshot = {
  currency: string;
  incomeMinor: number;
  expenseMinor: number;
  netResultMinor: number;
  assetsMinor: number;
  liabilitiesMinor: number;
  equityMinor: number;
  trialDebitMinor: number;
  trialCreditMinor: number;
  closedDays: number;
  warnings: MonthCloseCheck[];
};

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export function monthBounds(month: string) {
  if (!MONTH.test(month)) throw new SerametHttpError(400, "Choose a month like 2026-11");
  const [year, value] = month.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, value, 0)).getUTCDate();
  return { start: `${month}-01`, end: `${month}-${String(last).padStart(2, "0")}` };
}

/**
 * Closing a branch's month. A month closes once it has ended, every day that traded in it is
 * closed, the month before it is closed, payroll is approved and the books balance. Closing
 * keeps the month's figures, and from then on the database refuses any journal dated in it.
 */
export class PeriodCloseService {
  constructor(
    private readonly db: D1Database,
    private readonly actor: ServerActor,
  ) {}

  private async branch(branchId: string) {
    authorizeBranchRead(this.actor, this.actor.tenantId, branchId);
    const branch = await this.db
      .prepare(
        `SELECT b.id,b.name,b.timezone,b.business_day_cutoff_minutes,t.default_currency
         FROM branches b JOIN tenants t ON t.id=b.tenant_id
         WHERE b.tenant_id=? AND b.id=? AND b.active=1`,
      )
      .bind(this.actor.tenantId, branchId)
      .first<{
        id: string;
        name: string;
        timezone: string;
        business_day_cutoff_minutes: number;
        default_currency: string;
      }>();
    if (!branch) throw new SerametHttpError(404, "Active branch not found");
    return branch;
  }

  private async record(branchId: string, start: string): Promise<MonthCloseRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT status,closed_by,closed_at,reopened_by,reopened_at,reopen_reason,snapshot_json,history_json
         FROM period_closes WHERE tenant_id=? AND branch_id=? AND period_start=?`,
      )
      .bind(this.actor.tenantId, branchId, start)
      .first<{
        status: "CLOSED" | "REOPENED";
        closed_by: string;
        closed_at: string;
        reopened_by: string | null;
        reopened_at: string | null;
        reopen_reason: string | null;
        snapshot_json: string;
        history_json: string;
      }>();
    if (!row) return null;
    return {
      status: row.status,
      closedBy: row.closed_by,
      closedAt: row.closed_at,
      reopenedBy: row.reopened_by,
      reopenedAt: row.reopened_at,
      reopenReason: row.reopen_reason,
      snapshot: JSON.parse(row.snapshot_json) as MonthCloseSnapshot,
      history: JSON.parse(row.history_json) as MonthCloseRecord["history"],
    };
  }

  /** The month's close record, if any, and what still stands in the way of closing it. */
  async review(branchId: string, month: string) {
    const branch = await this.branch(branchId);
    const { start, end } = monthBounds(month);
    const today = authoritativeBusinessDate({
      occurredAt: new Date().toISOString(),
      timezone: branch.timezone,
      cutoffMinutes: Number(branch.business_day_cutoff_minutes),
    });
    const record = await this.record(branch.id, start);
    const checks: MonthCloseCheck[] = [];
    if (end >= today)
      checks.push({
        code: "MONTH_NOT_ENDED",
        blocking: true,
        message: `The month ends on ${end}. Close it once its last business day is over.`,
      });
    const tenant = this.actor.tenantId;
    // Every month before this one that has entries in the books must already be closed.
    const earlier = await this.db
      .prepare(
        `SELECT MIN(je.business_date) AS first_open FROM journal_entries je
         WHERE je.tenant_id=? AND je.branch_id=? AND je.status='POSTED' AND je.business_date<?
           AND NOT EXISTS (
             SELECT 1 FROM period_closes pc
             WHERE pc.tenant_id=je.tenant_id AND pc.branch_id=je.branch_id AND pc.status='CLOSED'
               AND je.business_date>=pc.period_start AND je.business_date<=pc.period_end)`,
      )
      .bind(tenant, branch.id, start)
      .first<{ first_open: string | null }>();
    if (earlier?.first_open)
      checks.push({
        code: "EARLIER_MONTH_OPEN",
        blocking: true,
        message: `Close ${earlier.first_open.slice(0, 7)} first; months close in order.`,
      });
    // Any day that traded or was booked to must have its business day closed.
    const traded = await this.db
      .prepare(
        `SELECT business_date FROM invoices
           WHERE tenant_id=? AND branch_id=? AND business_date>=? AND business_date<=?
         UNION
         SELECT business_date FROM journal_entries
           WHERE tenant_id=? AND branch_id=? AND business_date>=? AND business_date<=?
             AND source_type NOT IN ('PAYROLL','PAYROLL_PAYMENT','STAFF_ADVANCE')`,
      )
      .bind(tenant, branch.id, start, end, tenant, branch.id, start, end)
      .all<{ business_date: string }>();
    const closedDays = await this.db
      .prepare(
        `SELECT business_date FROM day_closes
         WHERE tenant_id=? AND branch_id=? AND business_date>=? AND business_date<=? AND status='CLOSED'`,
      )
      .bind(tenant, branch.id, start, end)
      .all<{ business_date: string }>();
    const closed = new Set((closedDays.results ?? []).map((row) => row.business_date));
    const openDays = [...new Set((traded.results ?? []).map((row) => row.business_date))]
      .filter((date) => !closed.has(date))
      .sort();
    if (openDays.length)
      checks.push({
        code: "DAYS_NOT_CLOSED",
        blocking: true,
        message: `${openDays.length} business day(s) in this month are not closed. Close them on the Daily tab.`,
        dates: openDays,
      });
    // Staff with pay set on Payroll must have the month's payroll approved.
    const staff = await this.db
      .prepare(
        "SELECT payload_json FROM authoritative_records WHERE tenant_id=? AND entity_type='state:employees'",
      )
      .bind(tenant)
      .all<{ payload_json: string }>();
    const paidStaff = (staff.results ?? []).filter((row) => {
      const pay = JSON.parse(row.payload_json) as { branchId?: string; netMonthlyPay?: number };
      return pay.branchId === branch.id && Number(pay.netMonthlyPay ?? 0) > 0;
    });
    if (paidStaff.length > 0) {
      const run = await this.db
        .prepare("SELECT status FROM payroll_runs WHERE tenant_id=? AND branch_id=? AND month=?")
        .bind(tenant, branch.id, month)
        .first<{ status: string }>();
      if (!run)
        checks.push({
          code: "PAYROLL_NOT_APPROVED",
          blocking: true,
          message: "Approve this month's payroll on the Payroll page so wages are in the books.",
        });
      else if (run.status !== "PAID")
        checks.push({
          code: "PAYROLL_NOT_PAID",
          blocking: false,
          message: "Payroll is approved but not marked paid; wages stay owed into next month.",
        });
    }
    const statement = await new FinancialLedgerService(this.db, this.actor).statement({
      branchId: branch.id,
      from: start,
      to: end < today ? end : today,
    });
    if (!statement.trial.balanced)
      checks.push({
        code: "TRIAL_BALANCE_DIFFERENCE",
        blocking: true,
        message: "Debits and credits in this month do not agree.",
      });
    for (const issue of statement.issues)
      checks.push({
        code: issue.code,
        blocking: BLOCKING_LEDGER_ISSUES.has(issue.code),
        message: issue.detail,
      });
    const snapshot: MonthCloseSnapshot = {
      currency: statement.scope.currency,
      incomeMinor: statement.incomeStatement.incomeMinor,
      expenseMinor: statement.incomeStatement.expenseMinor,
      netResultMinor: statement.incomeStatement.netResultMinor,
      assetsMinor: statement.balanceSheet.assetsMinor,
      liabilitiesMinor: statement.balanceSheet.liabilitiesMinor,
      equityMinor: statement.balanceSheet.equityMinor,
      trialDebitMinor: statement.trial.periodDebitMinor,
      trialCreditMinor: statement.trial.periodCreditMinor,
      closedDays: closed.size,
      warnings: checks.filter((check) => !check.blocking),
    };
    return {
      month,
      start,
      end,
      branchName: branch.name,
      record,
      checks,
      canClose: record?.status !== "CLOSED" && !checks.some((check) => check.blocking),
      snapshot,
    };
  }

  async close(branchId: string, month: string, confirmed: unknown) {
    if (!this.actor.permissions.includes(permissions.financeJournalPost))
      throw new SerametHttpError(403, "Closing a month needs permission to post to the books");
    if (branchId !== this.actor.branchId)
      throw new SerametHttpError(403, "Switch to this branch before closing its month");
    if (confirmed !== true) throw new SerametHttpError(400, "Confirm the month close");
    const review = await this.review(branchId, month);
    if (review.record?.status === "CLOSED") return review;
    const blockers = review.checks.filter((check) => check.blocking);
    if (blockers.length)
      throw new SerametHttpError(
        409,
        `The month cannot close yet: ${blockers.map((check) => check.message).join(" ")}`,
      );
    const stamp = new Date().toISOString();
    const history = [
      ...(review.record?.history ?? []),
      { action: "CLOSED" as const, by: this.actor.name, at: stamp },
    ];
    const result = await this.db
      .prepare(
        `INSERT INTO period_closes
          (tenant_id,branch_id,period_start,period_end,status,closed_by,closed_at,snapshot_json,history_json,version)
         VALUES (?,?,?,?,'CLOSED',?,?,?,?,1)
         ON CONFLICT(tenant_id,branch_id,period_start) DO UPDATE SET
           status='CLOSED',closed_by=excluded.closed_by,closed_at=excluded.closed_at,
           reopened_by=NULL,reopened_at=NULL,reopen_reason=NULL,
           snapshot_json=excluded.snapshot_json,history_json=excluded.history_json,
           version=period_closes.version+1
         WHERE period_closes.status='REOPENED'`,
      )
      .bind(
        this.actor.tenantId,
        branchId,
        review.start,
        review.end,
        this.actor.name,
        stamp,
        JSON.stringify(review.snapshot),
        JSON.stringify(history),
      )
      .run();
    if (!result.meta?.changes)
      throw new SerametHttpError(409, "The month was closed by someone else; refresh");
    return this.review(branchId, month);
  }

  async reopen(branchId: string, month: string, reason: unknown) {
    if (!this.actor.permissions.includes(permissions.financeManage))
      throw new SerametHttpError(403, "Reopening a month needs finance management permission");
    if (branchId !== this.actor.branchId)
      throw new SerametHttpError(403, "Switch to this branch before reopening its month");
    const why = typeof reason === "string" ? reason.trim() : "";
    if (why.length < 5) throw new SerametHttpError(400, "Say why the month is being reopened");
    const { start } = monthBounds(month);
    const record = await this.record(branchId, start);
    if (record?.status !== "CLOSED") throw new SerametHttpError(409, "That month is not closed");
    const later = await this.db
      .prepare(
        `SELECT period_start FROM period_closes
         WHERE tenant_id=? AND branch_id=? AND status='CLOSED' AND period_start>? LIMIT 1`,
      )
      .bind(this.actor.tenantId, branchId, start)
      .first<{ period_start: string }>();
    if (later)
      throw new SerametHttpError(
        409,
        `Reopen ${later.period_start.slice(0, 7)} first; a later closed month builds on this one.`,
      );
    const stamp = new Date().toISOString();
    const history = [
      ...record.history,
      { action: "REOPENED" as const, by: this.actor.name, at: stamp, reason: why },
    ];
    const result = await this.db
      .prepare(
        `UPDATE period_closes SET status='REOPENED',reopened_by=?,reopened_at=?,reopen_reason=?,
           history_json=?,version=version+1
         WHERE tenant_id=? AND branch_id=? AND period_start=? AND status='CLOSED'`,
      )
      .bind(
        this.actor.name,
        stamp,
        why,
        JSON.stringify(history),
        this.actor.tenantId,
        branchId,
        start,
      )
      .run();
    if (!result.meta?.changes)
      throw new SerametHttpError(409, "The month changed while reopening; refresh");
    return this.review(branchId, month);
  }
}
