import { verifyInvoiceComponents, type InvoiceComponents } from "@/payments/invoice-components";
import { ServerOperationError } from "@/server/errors";
import type { D1Database, D1PreparedStatement } from "./d1";
import { standardAccountStatements } from "./till-payout-ledger";

const keys = ["CUSTOMER_RECEIVABLE", "SALES_REVENUE", "TAX_PAYABLE", "SERVICE_CHARGE"] as const;
type MappingKey = (typeof keys)[number] | "DELIVERY_PAYABLE" | "DELIVERY_FEES";
/** Plain names for the till's error message; the mapping keys are internal codes. */
const accountLabels: Record<MappingKey, string> = {
  CUSTOMER_RECEIVABLE: "customer receivables",
  SALES_REVENUE: "sales income",
  TAX_PAYABLE: "tax payable",
  SERVICE_CHARGE: "service charge income",
  DELIVERY_PAYABLE: "rider delivery payable",
  DELIVERY_FEES: "delivery fee income",
};
type Accounts = Record<(typeof keys)[number], string> & {
  DELIVERY_PAYABLE?: string;
  DELIVERY_FEES?: string;
};
/** As in the standard chart (onboarding/starter-setup.ts). */
const RIDER_DELIVERY_ACCOUNT = {
  mappingKey: "DELIVERY_PAYABLE",
  mappingId: "account-map-tenant-delivery-payable",
  code: "2300",
  name: "Rider delivery payable",
  accountType: "LIABILITY",
  purpose: "rider delivery fees",
} as const;
type LedgerSnapshot = {
  version: 1;
  branchId: string;
  businessDate: string;
  currency: string;
  accounts: Accounts;
  components: InvoiceComponents;
  posted: boolean;
  reversed: boolean;
};
type Mapping = {
  mapping_key: string;
  mapping_branch: string | null;
  status: string;
  finance_signoff_status: string;
  id: string | null;
  account_branch: string | null;
  active: number;
  currency: string;
  account_type: string;
};
type InvoiceInput = {
  tenantId: string;
  invoiceId: string;
  branchId: string;
  businessDate: string;
  currency: string;
  payload: Record<string, unknown>;
  correlationId: string;
  actorId: string;
  stamp: string;
};

function approvedPostingGuard(input: InvoiceInput, accounts: Accounts) {
  const values: string[] = [];
  const postingKeys: MappingKey[] = [
    ...keys,
    ...(accounts.DELIVERY_PAYABLE ? ["DELIVERY_PAYABLE" as const] : []),
    ...(accounts.DELIVERY_FEES ? ["DELIVERY_FEES" as const] : []),
  ];
  const clauses = postingKeys.map((key) => {
    const types =
      key === "CUSTOMER_RECEIVABLE"
        ? "'ASSET','CUSTOMER_RECEIVABLE'"
        : key === "TAX_PAYABLE" || key === "DELIVERY_PAYABLE"
          ? "'LIABILITY'"
          : "'INCOME','REVENUE'";
    values.push(
      input.tenantId,
      key,
      accounts[key]!,
      input.currency,
      input.branchId,
      input.branchId,
      input.branchId,
    );
    return `EXISTS (
      SELECT 1 FROM setup_account_mappings m JOIN accounts a ON a.tenant_id=m.tenant_id AND a.id=m.account_id
      WHERE m.tenant_id=? AND m.mapping_key=? AND m.account_id=?
        AND m.status='CONFIGURED' AND m.finance_signoff_status='APPROVED'
        AND a.active=1 AND a.currency=? AND a.account_type IN (${types})
        AND (a.branch_id IS NULL OR a.branch_id=?)
        AND (m.branch_id=? OR (m.branch_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM setup_account_mappings branch_override
          WHERE branch_override.tenant_id=m.tenant_id AND branch_override.mapping_key=m.mapping_key AND branch_override.branch_id=?
        )))
    )`;
  });
  return { sql: clauses.join(" AND "), values };
}

function reject(message: string): never {
  throw new ServerOperationError("VALIDATION_FAILED", 422, message);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function components(payload: Record<string, unknown>, currency: string) {
  if (!record(payload.financialComponents))
    reject("Recorded invoice components are required for accounting");
  try {
    return verifyInvoiceComponents(
      payload.financialComponents as InvoiceComponents,
      {
        subtotal: payload.subtotal as number,
        tax: payload.tax as number,
        total: payload.total as number,
      },
      currency,
    );
  } catch {
    return reject("Invoice components do not reconcile with authoritative totals");
  }
}

function readSnapshot(payload: Record<string, unknown>): LedgerSnapshot {
  const snapshot = payload.invoiceLedger;
  const accounts = record(snapshot) && record(snapshot.accounts) ? snapshot.accounts : undefined;
  if (
    !record(snapshot) ||
    snapshot.version !== 1 ||
    !accounts ||
    keys.some((key) => typeof accounts[key] !== "string") ||
    typeof snapshot.posted !== "boolean" ||
    typeof snapshot.reversed !== "boolean" ||
    typeof snapshot.branchId !== "string" ||
    typeof snapshot.businessDate !== "string" ||
    typeof snapshot.currency !== "string"
  ) {
    return reject(
      "Existing invoice needs explicit accounting reconciliation before further changes",
    );
  }
  const verified = components(payload, snapshot.currency);
  if ((verified.deliveryPayableMinor ?? 0) > 0 && typeof accounts.DELIVERY_PAYABLE !== "string")
    reject("Delivery payable accounting snapshot is missing");
  if (
    (verified.deliveryChargeMinor ?? 0) > (verified.deliveryPayableMinor ?? 0) &&
    typeof accounts.DELIVERY_FEES !== "string"
  )
    reject("Delivery revenue accounting snapshot is missing");
  if (!record(snapshot.components) || !sameComponents(verified, snapshot.components)) {
    reject("Persisted invoice accounting snapshot is inconsistent");
  }
  return snapshot as LedgerSnapshot;
}

function sameComponents(
  left: InvoiceComponents,
  right: Record<string, unknown> | InvoiceComponents,
) {
  return (
    (
      [
        "version",
        "currency",
        "grossSalesMinor",
        "discountsMinor",
        "netSalesMinor",
        "serviceChargeMinor",
        "taxMinor",
        "totalMinor",
      ] as const
    ).every((key) => left[key] === right[key]) &&
    (left.deliveryChargeMinor ?? 0) === (right.deliveryChargeMinor ?? 0) &&
    (left.deliveryPayableMinor ?? 0) === (right.deliveryPayableMinor ?? 0)
  );
}

/** Normalized journals are the financial authority; these statements join the existing atomic mutation. */
export class PosInvoiceLedger {
  private readonly snapshots = new Map<string, LedgerSnapshot>();

  /** The rider account this save creates, so its other invoices reuse it. */
  private createdRiderAccountId: string | undefined;

  constructor(private readonly db: D1Database) {}

  private async accounts(
    input: InvoiceInput,
  ): Promise<{ accounts: Accounts; statements: D1PreparedStatement[] }> {
    const rows = await this.db
      .prepare(
        `SELECT m.mapping_key,m.branch_id AS mapping_branch,m.status,m.finance_signoff_status,
              a.id,a.branch_id AS account_branch,a.active,a.currency,a.account_type
       FROM setup_account_mappings m LEFT JOIN accounts a
         ON a.tenant_id=m.tenant_id AND a.id=m.account_id
       WHERE m.tenant_id=? AND (m.branch_id=? OR m.branch_id IS NULL)`,
      )
      .bind(input.tenantId, input.branchId)
      .all<Mapping>();
    const amounts = components(input.payload, input.currency);
    const postingKeys: MappingKey[] = [
      ...keys,
      ...((amounts.deliveryPayableMinor ?? 0) > 0 ? ["DELIVERY_PAYABLE" as const] : []),
      ...((amounts.deliveryChargeMinor ?? 0) > (amounts.deliveryPayableMinor ?? 0)
        ? ["DELIVERY_FEES" as const]
        : []),
    ];
    // A restaurant set up before this account joined the standard chart gets it with its first
    // rider fee. One that is mapped but unapproved or unusable is Finance's decision: refused below.
    const statements: D1PreparedStatement[] = [];
    const riderUnmapped = !(rows.results ?? []).some(
      (row) => row.mapping_key === "DELIVERY_PAYABLE",
    );
    if (postingKeys.includes("DELIVERY_PAYABLE") && riderUnmapped && !this.createdRiderAccountId) {
      const created = await standardAccountStatements(this.db, input, RIDER_DELIVERY_ACCOUNT);
      this.createdRiderAccountId = created.accountId;
      statements.push(...created.statements);
    }
    const selected = postingKeys.map((key) => {
      if (key === "DELIVERY_PAYABLE" && riderUnmapped && this.createdRiderAccountId)
        return [key, this.createdRiderAccountId] as const;
      const candidates = (rows.results ?? []).filter((row) => row.mapping_key === key);
      const mapping =
        candidates.find((row) => row.mapping_branch === input.branchId) ??
        candidates.find((row) => row.mapping_branch === null);
      const types =
        key === "CUSTOMER_RECEIVABLE"
          ? ["ASSET", "CUSTOMER_RECEIVABLE"]
          : key === "TAX_PAYABLE" || key === "DELIVERY_PAYABLE"
            ? ["LIABILITY"]
            : ["INCOME", "REVENUE"];
      if (
        !mapping?.id ||
        mapping.status !== "CONFIGURED" ||
        mapping.finance_signoff_status !== "APPROVED" ||
        mapping.active !== 1 ||
        mapping.currency !== input.currency ||
        (mapping.account_branch !== null && mapping.account_branch !== input.branchId) ||
        !types.includes(mapping.account_type)
      ) {
        reject(
          `Order not saved: this branch's books have no approved ${accountLabels[key]} account in ${input.currency}. Add one in Setup Centre, then try again.`,
        );
      }
      return [key, mapping.id] as const;
    });
    return { accounts: Object.fromEntries(selected) as Accounts, statements };
  }

  async prepare(input: InvoiceInput) {
    const closed = await this.db
      .prepare(
        "SELECT id FROM day_closes WHERE tenant_id=? AND branch_id=? AND business_date=? AND status='CLOSED'",
      )
      .bind(input.tenantId, input.branchId, input.businessDate)
      .first();
    const prior = await this.db
      .prepare("SELECT payload_json FROM invoices WHERE tenant_id=? AND id=?")
      .bind(input.tenantId, input.invoiceId)
      .first<{ payload_json: string }>();
    const previous = prior ? readSnapshot(JSON.parse(prior.payload_json)) : undefined;
    if (previous?.posted && previous.components.totalMinor > 0) {
      for (const sourceType of previous.reversed
        ? ["POS_INVOICE", "POS_INVOICE_REVERSAL"]
        : ["POS_INVOICE"]) {
        const journal = await this.db
          .prepare(
            "SELECT id FROM journal_entries WHERE tenant_id=? AND branch_id=? AND source_type=? AND source_id=? AND status='POSTED'",
          )
          .bind(input.tenantId, input.branchId, sourceType, input.invoiceId)
          .first();
        if (!journal)
          reject(
            "Persisted invoice posting is missing; explicit accounting reconciliation is required",
          );
      }
    }
    const current = components(input.payload, input.currency);
    const status = input.payload.status;
    const payable = ["OPEN", "PARTIAL", "PENDING", "PAID", "PROVIDER_RECEIVABLE"].includes(
      String(status),
    );
    const cancelled = ["VOID", "MERGED", "SPLIT"].includes(String(status));
    if (!payable && !cancelled && status !== "DRAFT_BILL")
      reject("Unsupported invoice accounting status");
    if (
      previous &&
      (previous.branchId !== input.branchId ||
        previous.currency !== input.currency ||
        previous.businessDate !== input.businessDate)
    )
      reject("Posted invoice accounting scope cannot change");
    if (previous?.posted && !sameComponents(previous.components, current)) {
      reject("Posted invoice amounts cannot change; use an authorized credit or debit adjustment");
    }
    if (previous?.reversed && payable)
      reject("A reversed invoice cannot be reopened for collection");
    if (cancelled && input.payload.paid !== 0)
      reject("A paid invoice requires an authorized refund or credit adjustment");
    const post = payable && !previous?.posted;
    const reverse = cancelled && Boolean(previous?.posted) && !previous?.reversed;
    // A closed day's sales stay as reported. A bill it carried over unpaid can still be
    // collected later: that changes what was paid, not what the day posted.
    if (closed && (post || reverse || !previous || cancelled))
      reject(
        "The invoice belongs to a closed business period; use an authorized correction workflow",
      );
    const { accounts, statements } = previous?.posted
      ? { accounts: previous.accounts, statements: [] as D1PreparedStatement[] }
      : await this.accounts(input);
    const snapshot: LedgerSnapshot = {
      version: 1,
      branchId: input.branchId,
      currency: input.currency,
      businessDate: input.businessDate,
      accounts,
      components: current,
      posted: Boolean(previous?.posted) || post,
      reversed: Boolean(previous?.reversed) || reverse,
    };
    this.snapshots.set(input.invoiceId, snapshot);
    if ((post || reverse) && current.totalMinor > 0) {
      const sourceType = reverse ? "POS_INVOICE_REVERSAL" : "POS_INVOICE";
      const journalId = `${sourceType}:${input.invoiceId}`;
      // A failed write-boundary check violates the mandatory tenant constraint,
      // aborting the whole batch even if an orphan draft journal already exists.
      const guard = reverse ? { sql: "1=1", values: [] } : approvedPostingGuard(input, accounts);
      const lines = [
        { accountId: accounts.CUSTOMER_RECEIVABLE, signed: current.totalMinor },
        { accountId: accounts.SALES_REVENUE, signed: -current.netSalesMinor },
        ...((current.deliveryChargeMinor ?? 0) > (current.deliveryPayableMinor ?? 0)
          ? [
              {
                accountId: accounts.DELIVERY_FEES!,
                signed: -((current.deliveryChargeMinor ?? 0) - (current.deliveryPayableMinor ?? 0)),
              },
            ]
          : []),
        ...(current.deliveryPayableMinor
          ? [{ accountId: accounts.DELIVERY_PAYABLE!, signed: -current.deliveryPayableMinor }]
          : []),
        { accountId: accounts.SERVICE_CHARGE, signed: -current.serviceChargeMinor },
        { accountId: accounts.TAX_PAYABLE, signed: -current.taxMinor },
      ].filter((line) => line.signed !== 0);
      statements.push(
        this.db
          .prepare(
            `INSERT INTO journal_entries
         (tenant_id,id,branch_id,source_type,source_id,business_date,status,description,
          correlation_id,payload_json,created_at,posted_at)
         SELECT CASE WHEN (${guard.sql}) THEN ? ELSE NULL END,?,?,?,?,?,'DRAFT',?,?,?,?,NULL`,
          )
          .bind(
            ...guard.values,
            input.tenantId,
            journalId,
            input.branchId,
            sourceType,
            input.invoiceId,
            input.businessDate,
            reverse ? "Unpaid invoice reversal" : "Invoice revenue recognition",
            input.correlationId,
            JSON.stringify({ invoiceId: input.invoiceId, actorId: input.actorId, ...snapshot }),
            input.stamp,
          ),
      );
      lines.forEach((line, index) => {
        const signed = reverse ? -line.signed : line.signed;
        statements.push(
          this.db
            .prepare(
              `INSERT INTO journal_lines
           (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,currency,payload_json)
           VALUES (?,?,?,?,?,?,?,'{}')`,
            )
            .bind(
              input.tenantId,
              journalId,
              index + 1,
              line.accountId,
              Math.max(0, signed),
              Math.max(0, -signed),
              input.currency,
            ),
        );
      });
      statements.push(
        this.db
          .prepare(
            "UPDATE journal_entries SET status='POSTED',posted_at=? WHERE tenant_id=? AND id=? AND status='DRAFT'",
          )
          .bind(input.stamp, input.tenantId, journalId),
      );
    }
    return { snapshot, statements };
  }

  async assertCollectionAccount(
    tenantId: string,
    invoiceId: string,
    branchId: string,
    currency: string,
    receivable: string | undefined,
  ) {
    let snapshot = this.snapshots.get(invoiceId);
    if (!snapshot) {
      const row = await this.db
        .prepare("SELECT payload_json FROM invoices WHERE tenant_id=? AND id=?")
        .bind(tenantId, invoiceId)
        .first<{ payload_json: string }>();
      if (!row) reject("Invoice accounting record is unavailable");
      snapshot = readSnapshot(JSON.parse(row.payload_json));
    }
    if (
      !snapshot.posted ||
      snapshot.reversed ||
      snapshot.branchId !== branchId ||
      snapshot.currency !== currency ||
      snapshot.accounts.CUSTOMER_RECEIVABLE !== receivable
    ) {
      reject("Payment receivable mapping must match the invoice's authorized accounting scope");
    }
    const active = await this.db
      .prepare(
        "SELECT id FROM accounts WHERE tenant_id=? AND id=? AND active=1 AND currency=? AND (branch_id=? OR branch_id IS NULL)",
      )
      .bind(tenantId, receivable, currency, branchId)
      .first();
    if (!active)
      reject("The invoice receivable account is no longer active in this branch and currency");
  }
}
