import { authorizeBranchRead, SerametHttpError, type ServerActor } from "@/lib/seramet-auth";
import { monthBounds } from "@/finance/period-close-service";
import { parseMajorAmount } from "@/payments/money";
import { permissions } from "@/platform/permissions";
import { authoritativeBusinessDate } from "@/server/business-date";
import type { D1Database } from "@/server/database/d1";
import { mappedAccounts, postedJournalStatements } from "@/server/database/posted-journal";
import { payrollAttendance } from "@/server/payroll-attendance";

export type PaymentSource = "CASH" | "PAYMENT_CLEARING";

export type PayrollLine = {
  userId: string;
  name: string;
  employeeCode: string | null;
  basePayMinor: number;
  lateMinutes: number;
  lateDeductionMinor: number;
  advancesMinor: number;
  netPayMinor: number;
};

export type StaffAdvance = {
  id: string;
  userId: string;
  amountMinor: number;
  businessDate: string;
  reason: string;
  paymentSource: PaymentSource;
  paymentReference: string | null;
  status: "OUTSTANDING" | "DEDUCTED";
  payrollMonth: string | null;
  createdBy: string;
};

const WAGES = {
  key: "WAGES_EXPENSE",
  types: ["EXPENSE"],
  label: "wages expense",
  standard: {
    code: "6400",
    name: "Wages and salaries",
    accountType: "EXPENSE",
    mappingId: "account-map-tenant-wages-expense",
    purpose: "wages before approving payroll",
  },
} as const;
const WAGES_PAYABLE = {
  key: "WAGES_PAYABLE",
  types: ["LIABILITY"],
  label: "wages payable",
  standard: {
    code: "2200",
    name: "Wages payable",
    accountType: "LIABILITY",
    mappingId: "account-map-tenant-wages-payable",
    purpose: "wages owed before approving payroll",
  },
} as const;
const STAFF_ADVANCES = {
  key: "STAFF_ADVANCES",
  types: ["ASSET"],
  label: "staff advances",
  standard: {
    code: "1250",
    name: "Staff advances",
    accountType: "ASSET",
    mappingId: "account-map-tenant-staff-advances",
    purpose: "salary advances before paying one",
  },
} as const;
const SOURCE = {
  CASH: { key: "CASH", types: ["CASH", "ASSET"], label: "cash" },
  PAYMENT_CLEARING: {
    key: "PAYMENT_CLEARING",
    types: ["ASSET", "BANK", "CASH"],
    label: "payment clearing (M-Pesa or bank)",
  },
} as const;

function paymentSource(value: unknown): PaymentSource {
  if (value === "CASH" || value === "PAYMENT_CLEARING") return value;
  throw new SerametHttpError(400, "Choose whether it was paid in cash or by M-Pesa or bank");
}

function closedError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("PERIOD_CLOSED"))
    throw new SerametHttpError(409, "That month's books are closed; reopen it first");
  throw error;
}

/**
 * Payroll in the books. Approving a month books what the staff earned (wages, less lateness)
 * as owed, deducting any salary advances already paid to them. Marking it paid clears what is
 * owed against cash or M-Pesa/bank. A salary advance is booked when it is handed over.
 * "Cash" here is office or safe cash, not a till drawer: money out of a till is recorded as
 * cash out on Payment Control.
 */
export class PayrollLedgerService {
  constructor(
    private readonly db: D1Database,
    private readonly actor: ServerActor,
  ) {}

  private require() {
    if (!this.actor.permissions.includes(permissions.payrollManage))
      throw new SerametHttpError(403, "Payroll permission is required");
  }

  private async branch(branchId: string, write: boolean) {
    this.require();
    authorizeBranchRead(this.actor, this.actor.tenantId, branchId);
    if (write && branchId !== this.actor.branchId)
      throw new SerametHttpError(403, "Switch to this branch before changing its payroll");
    const branch = await this.db
      .prepare(
        `SELECT b.id,b.timezone,b.business_day_cutoff_minutes,t.default_currency
         FROM branches b JOIN tenants t ON t.id=b.tenant_id
         WHERE b.tenant_id=? AND b.id=? AND b.active=1`,
      )
      .bind(this.actor.tenantId, branchId)
      .first<{
        id: string;
        timezone: string;
        business_day_cutoff_minutes: number;
        default_currency: string;
      }>();
    if (!branch) throw new SerametHttpError(404, "Active branch not found");
    return {
      ...branch,
      today: authoritativeBusinessDate({
        occurredAt: new Date().toISOString(),
        timezone: branch.timezone,
        cutoffMinutes: Number(branch.business_day_cutoff_minutes),
      }),
    };
  }

  private async advances(branchId: string): Promise<StaffAdvance[]> {
    const rows = await this.db
      .prepare(
        `SELECT id,user_id,amount_minor,business_date,reason,payment_source,payment_reference,
                status,payroll_month,created_by
         FROM staff_advances WHERE tenant_id=? AND branch_id=?
         ORDER BY business_date DESC,created_at DESC LIMIT 500`,
      )
      .bind(this.actor.tenantId, branchId)
      .all<Record<string, unknown>>();
    return (rows.results ?? []).map((row) => ({
      id: String(row["id"]),
      userId: String(row["user_id"]),
      amountMinor: Number(row["amount_minor"]),
      businessDate: String(row["business_date"]),
      reason: String(row["reason"]),
      paymentSource: row["payment_source"] as PaymentSource,
      paymentReference: (row["payment_reference"] as string | null) ?? null,
      status: row["status"] as StaffAdvance["status"],
      payrollMonth: (row["payroll_month"] as string | null) ?? null,
      createdBy: String(row["created_by"]),
    }));
  }

  /** What each person is owed for the month, from their pay, clock-ins and open advances. */
  private async lines(branchId: string, month: string, currency: string) {
    const attendance = await payrollAttendance(this.db, this.actor, branchId, month);
    const pay = await this.db
      .prepare(
        "SELECT entity_id,payload_json FROM authoritative_records WHERE tenant_id=? AND entity_type='state:employees'",
      )
      .bind(this.actor.tenantId)
      .all<{ entity_id: string; payload_json: string }>();
    const payById = new Map(
      (pay.results ?? []).map((row) => [
        row.entity_id,
        JSON.parse(row.payload_json) as {
          netMonthlyPay?: number;
          monthlyWorkDays?: number;
          standardDailyHours?: number;
        },
      ]),
    );
    const open = (await this.advances(branchId)).filter((row) => row.status === "OUTSTANDING");
    const lines: PayrollLine[] = [];
    for (const employee of attendance.employees) {
      const record = payById.get(employee.id);
      const baseMinor = parseMajorAmount(Number(record?.netMonthlyPay ?? 0), currency);
      const owedAdvances = open
        .filter((row) => row.userId === employee.id)
        .reduce((sum, row) => sum + row.amountMinor, 0);
      if (baseMinor <= 0 && owedAdvances <= 0) continue;
      const scheduled = Math.max(
        1,
        Math.round(
          Number(record?.monthlyWorkDays ?? 26) * Number(record?.standardDailyHours ?? 8) * 60,
        ),
      );
      const late = Math.min(baseMinor, Math.round((baseMinor * employee.lateMinutes) / scheduled));
      lines.push({
        userId: employee.id,
        name: employee.name,
        employeeCode: employee.employeeCode,
        basePayMinor: baseMinor,
        lateMinutes: employee.lateMinutes,
        lateDeductionMinor: late,
        advancesMinor: owedAdvances,
        netPayMinor: baseMinor - late - owedAdvances,
      });
    }
    return lines;
  }

  async month(branchId: string, month: string) {
    const branch = await this.branch(branchId, false);
    monthBounds(month);
    const run = await this.db
      .prepare(
        `SELECT status,gross_minor,deductions_minor,advances_minor,net_minor,lines_json,approved_by,
                approved_at,paid_by,paid_at,payment_source,payment_reference
         FROM payroll_runs WHERE tenant_id=? AND branch_id=? AND month=?`,
      )
      .bind(this.actor.tenantId, branch.id, month)
      .first<Record<string, unknown>>();
    return {
      month,
      currency: branch.default_currency,
      run: run
        ? {
            status: run["status"] as "APPROVED" | "PAID",
            grossMinor: Number(run["gross_minor"]),
            deductionsMinor: Number(run["deductions_minor"]),
            advancesMinor: Number(run["advances_minor"]),
            netMinor: Number(run["net_minor"]),
            lines: JSON.parse(String(run["lines_json"])) as PayrollLine[],
            approvedBy: String(run["approved_by"]),
            approvedAt: String(run["approved_at"]),
            paidBy: (run["paid_by"] as string | null) ?? null,
            paidAt: (run["paid_at"] as string | null) ?? null,
            paymentSource: (run["payment_source"] as PaymentSource | null) ?? null,
            paymentReference: (run["payment_reference"] as string | null) ?? null,
          }
        : null,
      preview: run ? null : await this.lines(branch.id, month, branch.default_currency),
      advances: await this.advances(branch.id),
    };
  }

  async approve(branchId: string, month: string, correlationId: string) {
    const branch = await this.branch(branchId, true);
    const { start, end } = monthBounds(month);
    if (start > branch.today) throw new SerametHttpError(409, "That month has not started yet");
    const existing = await this.db
      .prepare("SELECT status FROM payroll_runs WHERE tenant_id=? AND branch_id=? AND month=?")
      .bind(this.actor.tenantId, branch.id, month)
      .first<{ status: string }>();
    if (existing) return this.month(branch.id, month);
    const currency = branch.default_currency;
    const lines = await this.lines(branch.id, month, currency);
    if (!lines.length)
      throw new SerametHttpError(409, "No one has pay set for this month; set pay first");
    const short = lines.find((line) => line.netPayMinor < 0);
    if (short)
      throw new SerametHttpError(
        409,
        `${short.name}'s advances are more than this month's pay; record the rest next month`,
      );
    const gross = lines.reduce((sum, line) => sum + line.basePayMinor, 0);
    const late = lines.reduce((sum, line) => sum + line.lateDeductionMinor, 0);
    const advances = lines.reduce((sum, line) => sum + line.advancesMinor, 0);
    const net = lines.reduce((sum, line) => sum + line.netPayMinor, 0);
    const stamp = new Date().toISOString();
    const { accounts, statements } = await mappedAccounts(
      this.db,
      {
        tenantId: this.actor.tenantId,
        branchId: branch.id,
        currency,
        actorId: this.actor.id,
        stamp,
      },
      [WAGES, WAGES_PAYABLE, ...(advances > 0 ? [STAFF_ADVANCES] : [])],
    );
    const journalId = `JRN-PAYROLL-${branch.id}-${month}`;
    const expense = gross - late;
    const batch = [
      ...statements,
      ...(expense > 0
        ? postedJournalStatements(this.db, {
            tenantId: this.actor.tenantId,
            id: journalId,
            branchId: branch.id,
            sourceType: "PAYROLL",
            sourceId: `${branch.id}:${month}`,
            businessDate: end,
            description: `Payroll ${month}: ${lines.length} staff`,
            correlationId,
            currency,
            payload: { month, staff: lines.length, approvedBy: this.actor.name },
            stamp,
            lines: [
              { accountId: accounts.get(WAGES.key)!, debitMinor: expense, creditMinor: 0 },
              ...(advances > 0
                ? [
                    {
                      accountId: accounts.get(STAFF_ADVANCES.key)!,
                      debitMinor: 0,
                      creditMinor: advances,
                    },
                  ]
                : []),
              { accountId: accounts.get(WAGES_PAYABLE.key)!, debitMinor: 0, creditMinor: net },
            ],
          })
        : []),
      this.db
        .prepare(
          `INSERT INTO payroll_runs
            (tenant_id,branch_id,month,status,currency,gross_minor,deductions_minor,advances_minor,
             net_minor,lines_json,approved_by,approved_at,accrual_journal_id,version)
           VALUES (?,?,?,'APPROVED',?,?,?,?,?,?,?,?,?,1)`,
        )
        .bind(
          this.actor.tenantId,
          branch.id,
          month,
          currency,
          gross,
          late,
          advances,
          net,
          JSON.stringify(lines),
          this.actor.name,
          stamp,
          journalId,
        ),
      ...lines
        .filter((line) => line.advancesMinor > 0)
        .map((line) =>
          this.db
            .prepare(
              `UPDATE staff_advances SET status='DEDUCTED',payroll_month=?,updated_at=?
               WHERE tenant_id=? AND branch_id=? AND user_id=? AND status='OUTSTANDING'`,
            )
            .bind(month, stamp, this.actor.tenantId, branch.id, line.userId),
        ),
    ];
    try {
      await this.db.batch(batch);
    } catch (error) {
      const existingNow = await this.db
        .prepare("SELECT status FROM payroll_runs WHERE tenant_id=? AND branch_id=? AND month=?")
        .bind(this.actor.tenantId, branch.id, month)
        .first();
      if (existingNow) return this.month(branch.id, month);
      closedError(error);
    }
    return this.month(branch.id, month);
  }

  async pay(
    branchId: string,
    month: string,
    input: { source: unknown; reference: unknown },
    correlationId: string,
  ) {
    const branch = await this.branch(branchId, true);
    monthBounds(month);
    const source = paymentSource(input.source);
    const reference = typeof input.reference === "string" ? input.reference.trim() : "";
    if (source === "PAYMENT_CLEARING" && reference.length < 3)
      throw new SerametHttpError(400, "Enter the M-Pesa or bank reference of the wage payment");
    const run = await this.db
      .prepare(
        "SELECT status,net_minor,currency FROM payroll_runs WHERE tenant_id=? AND branch_id=? AND month=?",
      )
      .bind(this.actor.tenantId, branch.id, month)
      .first<{ status: string; net_minor: number; currency: string }>();
    if (!run) throw new SerametHttpError(409, "Approve the month's payroll first");
    if (run.status === "PAID") return this.month(branch.id, month);
    const stamp = new Date().toISOString();
    const journalId = `JRN-PAYROLL-PAID-${branch.id}-${month}`;
    const statements = [];
    if (Number(run.net_minor) > 0) {
      const { accounts, statements: setup } = await mappedAccounts(
        this.db,
        {
          tenantId: this.actor.tenantId,
          branchId: branch.id,
          currency: run.currency,
          actorId: this.actor.id,
          stamp,
        },
        [WAGES_PAYABLE, SOURCE[source]],
      );
      statements.push(
        ...setup,
        ...postedJournalStatements(this.db, {
          tenantId: this.actor.tenantId,
          id: journalId,
          branchId: branch.id,
          sourceType: "PAYROLL_PAYMENT",
          sourceId: `${branch.id}:${month}`,
          businessDate: branch.today,
          description: `Wages paid for ${month}${reference ? ` (${reference})` : ""}`,
          correlationId,
          currency: run.currency,
          payload: { month, source, reference: reference || null, paidBy: this.actor.name },
          stamp,
          lines: [
            {
              accountId: accounts.get(WAGES_PAYABLE.key)!,
              debitMinor: Number(run.net_minor),
              creditMinor: 0,
            },
            {
              accountId: accounts.get(source)!,
              debitMinor: 0,
              creditMinor: Number(run.net_minor),
            },
          ],
        }),
      );
    }
    statements.push(
      this.db
        .prepare(
          `UPDATE payroll_runs SET status='PAID',paid_by=?,paid_at=?,payment_source=?,
             payment_reference=?,payment_journal_id=?,version=version+1
           WHERE tenant_id=? AND branch_id=? AND month=? AND status='APPROVED'`,
        )
        .bind(
          this.actor.name,
          stamp,
          source,
          reference || null,
          Number(run.net_minor) > 0 ? journalId : null,
          this.actor.tenantId,
          branch.id,
          month,
        ),
    );
    try {
      await this.db.batch(statements);
    } catch (error) {
      const now = await this.db
        .prepare("SELECT status FROM payroll_runs WHERE tenant_id=? AND branch_id=? AND month=?")
        .bind(this.actor.tenantId, branch.id, month)
        .first<{ status: string }>();
      if (now?.status === "PAID") return this.month(branch.id, month);
      closedError(error);
    }
    return this.month(branch.id, month);
  }

  async advance(
    branchId: string,
    input: {
      userId: unknown;
      amountMinor: unknown;
      source: unknown;
      reference: unknown;
      reason: unknown;
      requestKey: unknown;
    },
    correlationId: string,
  ) {
    const branch = await this.branch(branchId, true);
    const source = paymentSource(input.source);
    const amount = Number(input.amountMinor);
    if (!Number.isSafeInteger(amount) || amount <= 0)
      throw new SerametHttpError(400, "Enter an advance greater than zero");
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (reason.length < 3) throw new SerametHttpError(400, "Say what the advance is for");
    const reference = typeof input.reference === "string" ? input.reference.trim() : "";
    if (source === "PAYMENT_CLEARING" && reference.length < 3)
      throw new SerametHttpError(400, "Enter the M-Pesa or bank reference of the advance");
    const key = typeof input.requestKey === "string" ? input.requestKey.trim() : "";
    if (!/^[A-Za-z0-9-]{8,80}$/.test(key))
      throw new SerametHttpError(400, "Advance request identity is missing");
    const id = `ADV-${key}`;
    const prior = await this.db
      .prepare("SELECT id FROM staff_advances WHERE tenant_id=? AND id=?")
      .bind(this.actor.tenantId, id)
      .first();
    if (prior) return this.month(branch.id, branch.today.slice(0, 7));
    const person = await this.db
      .prepare(
        `SELECT u.id,u.name FROM users u JOIN user_primary_branches pb
           ON pb.tenant_id=u.tenant_id AND pb.user_id=u.id AND pb.branch_id=?
         WHERE u.tenant_id=? AND u.id=? AND u.active=1`,
      )
      .bind(branch.id, this.actor.tenantId, String(input.userId ?? ""))
      .first<{ id: string; name: string }>();
    if (!person) throw new SerametHttpError(404, "Choose a current staff member of this branch");
    const stamp = new Date().toISOString();
    const { accounts, statements } = await mappedAccounts(
      this.db,
      {
        tenantId: this.actor.tenantId,
        branchId: branch.id,
        currency: branch.default_currency,
        actorId: this.actor.id,
        stamp,
      },
      [STAFF_ADVANCES, SOURCE[source]],
    );
    const journalId = `JRN-${id}`;
    try {
      await this.db.batch([
        ...statements,
        ...postedJournalStatements(this.db, {
          tenantId: this.actor.tenantId,
          id: journalId,
          branchId: branch.id,
          sourceType: "STAFF_ADVANCE",
          sourceId: id,
          businessDate: branch.today,
          description: `Salary advance to ${person.name}: ${reason}`,
          correlationId,
          currency: branch.default_currency,
          payload: { userId: person.id, source, reference: reference || null },
          stamp,
          lines: [
            { accountId: accounts.get(STAFF_ADVANCES.key)!, debitMinor: amount, creditMinor: 0 },
            { accountId: accounts.get(source)!, debitMinor: 0, creditMinor: amount },
          ],
        }),
        this.db
          .prepare(
            `INSERT INTO staff_advances
              (tenant_id,id,branch_id,user_id,amount_minor,currency,business_date,reason,payment_source,
               payment_reference,status,journal_id,created_by,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,'OUTSTANDING',?,?,?,?)`,
          )
          .bind(
            this.actor.tenantId,
            id,
            branch.id,
            person.id,
            amount,
            branch.default_currency,
            branch.today,
            reason,
            source,
            reference || null,
            journalId,
            this.actor.name,
            stamp,
            stamp,
          ),
      ]);
    } catch (error) {
      const now = await this.db
        .prepare("SELECT id FROM staff_advances WHERE tenant_id=? AND id=?")
        .bind(this.actor.tenantId, id)
        .first();
      if (!now) closedError(error);
    }
    return this.month(branch.id, branch.today.slice(0, 7));
  }
}
