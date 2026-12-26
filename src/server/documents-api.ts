import {
  authenticateSerametRequest,
  authorizeBranchRead,
  SerametHttpError,
  type SerametEnv,
  type ServerActor,
} from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import { ServerOperationError } from "@/server/errors";
import type { D1Database } from "@/server/database/d1";
import type { ReceiptRecord } from "@/lib/transaction-engine";
import type { InvoiceCollectionStatus, InvoiceListRow } from "@/lib/invoice-settlement-display";
import type { InvoiceBalance, InvoiceOverview } from "@/lib/invoice-overview";
import { minorDigits } from "@/payments/money";

// Invoice and receipt history by date, a page at a time, read from the
// relational tables the transaction repository keeps beside its snapshot.
// Back-office lists use this instead of the whole tenant history.

const BASE_PATH = "/api/seramet/documents/";
export const INVOICE_STATUS_FILTERS = ["all", "unpaid", "paid", "pending", "receivables"] as const;
export type InvoiceStatusFilter = (typeof INVOICE_STATUS_FILTERS)[number];

export type DocumentWindow = {
  from: string;
  to: string;
  branchId?: string;
  limit?: number;
  offset?: number;
};

export type DocumentPage<T> = { rows: T[]; hasMore: boolean; offset: number; limit: number };

function isoDate(value: string, label: string) {
  // Round-trip the date so 2026-02-31 is refused rather than read as 3 March.
  const parsed = new Date(value + "T00:00:00Z");
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  )
    throw new SerametHttpError(400, `Choose a valid ${label} date.`);
  return value;
}

type DocumentRow = {
  payload_json: string;
  business_date: string;
  collection_status?: InvoiceCollectionStatus;
  currency?: string;
  customer_due_minor?: number | string | null;
  provider_due_major?: number | string | null;
  direct_paid_minor?: number | string | null;
  marketplace_paid_major?: number | string | null;
};

function parsePayload<T>(json: string): T | null {
  try {
    const value = JSON.parse(json) as unknown;
    return value && typeof value === "object" ? (value as T) : null;
  } catch {
    return null;
  }
}

export class DocumentListService {
  constructor(
    private readonly db: D1Database,
    private readonly actor: ServerActor,
  ) {}

  private require(permission: string) {
    if (!this.actor.permissions.includes(permission))
      throw new SerametHttpError(403, "You don't have access to these documents.");
  }

  private async window(input: DocumentWindow) {
    const from = isoDate(input.from, "start");
    const to = isoDate(input.to, "end");
    const days = (Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86_400_000;
    if (days < 0) throw new SerametHttpError(400, "Choose a start date on or before the end date.");
    if (days > 366) throw new SerametHttpError(400, "Choose a period of a year or less.");
    const limit = input.limit ?? 100;
    const offset = input.offset ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new SerametHttpError(400, "Invalid page size.");
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000)
      throw new SerametHttpError(400, "Invalid page.");
    let branchIds: string[];
    if (input.branchId) {
      authorizeBranchRead(this.actor, this.actor.tenantId, input.branchId);
      branchIds = [input.branchId];
    } else if (this.actor.branchScope.type === "BRANCH") {
      if (!this.actor.branchId) throw new SerametHttpError(403, "Choose a branch first.");
      branchIds = [this.actor.branchId];
    } else {
      if (!this.actor.permissions.includes(permissions.tenantScopeAllBranches))
        throw new SerametHttpError(403, "You don't have access to all branches.");
      // Closed branches keep their history, as they do in the till's own copy.
      const result = await this.db
        .prepare("SELECT id FROM branches WHERE tenant_id=? ORDER BY id")
        .bind(this.actor.tenantId)
        .all<{ id: string }>();
      branchIds = (result.results ?? []).map((branch) => branch.id);
    }
    if (!branchIds.length) throw new SerametHttpError(409, "No branch is set up yet.");
    return {
      from,
      to,
      limit,
      offset,
      branchIds,
      branches: `branch_id IN (${branchIds.map(() => "?").join(",")})`,
    };
  }

  async invoices(
    input: DocumentWindow & { status?: InvoiceStatusFilter },
  ): Promise<DocumentPage<InvoiceListRow>> {
    this.require(permissions.invoicesView);
    const scope = await this.window(input);
    const status = input.status ?? "all";
    if (!INVOICE_STATUS_FILTERS.includes(status))
      throw new SerametHttpError(400, "Unsupported invoice filter.");
    const result = await this.db
      .prepare(
        `${this.invoiceClassification(scope.branches)}
        SELECT payload_json, business_date, collection_status, currency, customer_due_minor,
          provider_due_major, direct_paid_minor, marketplace_paid_major FROM classified
        WHERE (?='all' OR (?='receivables' AND provider_due_major>0) OR collection_status=?)
        ORDER BY business_date DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .bind(
        this.actor.tenantId,
        scope.from,
        scope.to,
        ...scope.branchIds,
        status,
        status,
        status,
        scope.limit + 1,
        scope.offset,
      )
      .all<DocumentRow>();
    return this.page(result.results ?? [], scope);
  }

  /** One scoped classification feeds both paginated rows and the overview. */
  private invoiceClassification(branches: string) {
    const due = "CAST(json_extract(c.payload_json, '$.amountDueMinor') AS NUMERIC)";
    const collected = "CAST(json_extract(c.payload_json, '$.collectedMinor') AS NUMERIC)";
    const expected =
      "CAST(COALESCE(json_extract(r.payload_json, '$.platformExpectedAmount'), json_extract(r.payload_json, '$.externallyCollectedAmount')) AS NUMERIC)";
    const settled = "CAST(json_extract(r.payload_json, '$.settledAmount') AS NUMERIC)";
    const merchant =
      "COALESCE(CAST(json_extract(r.payload_json, '$.merchantCollectedAmount') AS NUMERIC),0)";
    const originalCash =
      "CAST(json_extract(r.payload_json, '$.metadata.cashAmountDue') AS NUMERIC)>0 OR CAST(json_extract(o.payload_json, '$.externalSource.cashAmountDue') AS NUMERIC)>0";
    return `WITH scoped AS (
          SELECT * FROM invoices WHERE tenant_id=? AND business_date BETWEEN ? AND ?
            AND ${branches} AND status NOT IN ('MERGED','SPLIT')
        ), marketplace AS (
          SELECT i.id, MAX(CASE
            WHEN c.status <> 'CANCELLED' AND ${due} > ${collected} THEN 3
            WHEN r.status='DISPUTED' OR c.status IN ('DISPUTED','CANCELLED')
              OR (c.entity_id IS NOT NULL AND
                  (${due} IS NULL OR ${collected} IS NULL OR ${due}<=0 OR ${collected}<0))
              OR (c.entity_id IS NULL AND (
                CAST(json_extract(r.payload_json, '$.metadata.cashAmountDue') AS NUMERIC)>0
                OR CAST(json_extract(o.payload_json, '$.externalSource.cashAmountDue') AS NUMERIC)>0
              )) THEN 2
            WHEN CAST(COALESCE(json_extract(r.payload_json, '$.platformExpectedAmount'),
                       json_extract(r.payload_json, '$.externallyCollectedAmount')) AS NUMERIC)>0
              OR r.status='SETTLED' OR (${due}>0 AND ${collected}>=${due}) THEN 1
            ELSE 2 END) AS rank,
            MAX(CASE WHEN c.entity_id IS NULL AND ((${originalCash}) OR (${expected}=0 AND ${settled}=0 AND i.total_minor>0 AND r.status<>'SETTLED')) THEN NULL
              WHEN c.entity_id IS NULL THEN 0
              WHEN c.status='CANCELLED' OR json_extract(c.payload_json, '$.currency') IS NULL
                OR json_extract(c.payload_json, '$.currency')<>i.currency
                OR ${due} IS NULL OR ${collected} IS NULL OR ${due}<=0 OR ${collected}<0 THEN NULL
              WHEN ${due}>${collected} THEN ${due}-${collected} ELSE 0 END) AS customer_due_minor,
            MAX(CASE WHEN ${expected} IS NULL OR ${settled} IS NULL OR ${expected}<0 OR ${settled}<0 THEN NULL
              WHEN ${expected}>${settled} THEN ${expected}-${settled} ELSE 0 END) AS provider_due_major,
            MAX(CASE WHEN ${settled} IS NULL OR ${settled}<0 OR ${merchant}<0 THEN NULL
              ELSE ${settled}+${merchant} END) AS marketplace_paid_major
          FROM scoped i
          JOIN authoritative_records r ON r.tenant_id=i.tenant_id AND r.branch_id=i.branch_id
            AND r.entity_type='state:marketplaceReceivables' AND r.status<>'CANCELLED'
            AND json_extract(r.payload_json, '$.invoiceId')=i.id
            AND json_extract(r.payload_json, '$.currency')=i.currency
          LEFT JOIN authoritative_records c ON c.tenant_id=r.tenant_id AND c.branch_id=r.branch_id
            AND c.entity_type='payments:custodyObligations'
            AND json_extract(c.payload_json, '$.orderId')=json_extract(r.payload_json, '$.orderId')
          LEFT JOIN authoritative_records o ON o.tenant_id=r.tenant_id AND o.branch_id=r.branch_id
            AND o.entity_type='state:orders' AND o.entity_id=json_extract(r.payload_json, '$.orderId')
          WHERE i.status='PROVIDER_RECEIVABLE'
          GROUP BY i.id
        ), classified AS (
          SELECT i.payload_json, i.business_date, i.created_at, i.id, i.status, i.currency, i.total_minor, CASE
            WHEN i.status='VOID' THEN 'other'
            WHEN i.status='PENDING' THEN 'pending'
            WHEN i.status='PROVIDER_RECEIVABLE' THEN CASE m.rank
              WHEN 1 THEN 'paid' WHEN 3 THEN 'unpaid' ELSE 'pending' END
            WHEN COALESCE(json_extract(i.payload_json, '$.paymentStatus'), i.status)='PAID'
              THEN 'paid'
            WHEN i.paid_minor<i.total_minor THEN 'unpaid'
            ELSE 'other'
          END AS collection_status,
            CASE WHEN i.status='VOID' THEN 0 WHEN i.status='PROVIDER_RECEIVABLE' THEN m.customer_due_minor
              WHEN i.total_minor>i.paid_minor THEN i.total_minor-i.paid_minor ELSE 0 END AS customer_due_minor,
            CASE WHEN i.status='PROVIDER_RECEIVABLE' THEN m.provider_due_major ELSE 0 END AS provider_due_major,
            CASE WHEN i.status='VOID' OR i.status='PROVIDER_RECEIVABLE' THEN 0 ELSE i.paid_minor END AS direct_paid_minor,
            CASE WHEN i.status='PROVIDER_RECEIVABLE' THEN m.marketplace_paid_major ELSE 0 END AS marketplace_paid_major
          FROM scoped i LEFT JOIN marketplace m ON m.id=i.id
        )`;
  }

  async invoiceOverview(input: DocumentWindow): Promise<DocumentPage<InvoiceOverview>> {
    this.require(permissions.invoicesView);
    const scope = await this.window(input);
    const result = await this.db
      .prepare(
        `${this.invoiceClassification(scope.branches)}
       SELECT currency, SUM(total_minor) AS invoiced,
         SUM(COALESCE(customer_due_minor,0)) AS outstanding,
         SUM(COALESCE(provider_due_major,0)) AS receivables,
         SUM(direct_paid_minor) AS direct_paid,
         SUM(COALESCE(marketplace_paid_major,0)) AS marketplace_paid,
         SUM(CASE WHEN customer_due_minor>0 THEN 1 ELSE 0 END) AS open_count,
         SUM(CASE WHEN customer_due_minor IS NULL OR provider_due_major IS NULL
           OR marketplace_paid_major IS NULL THEN 1 ELSE 0 END) AS unknown_count,
         SUM(CASE WHEN customer_due_minor>0 AND json_extract(payload_json, '$.dueAt') < ?
           THEN customer_due_minor ELSE 0 END) AS overdue
       FROM classified WHERE status<>'VOID' GROUP BY currency`,
      )
      .bind(this.actor.tenantId, scope.from, scope.to, ...scope.branchIds, new Date().toISOString())
      .all<Record<string, string | number>>();
    const rows = (result.results ?? []).map((row): InvoiceOverview => {
      const currency = String(row.currency);
      const scale = 10 ** minorDigits(currency);
      return {
        currency,
        invoiced: Number(row.invoiced) / scale,
        outstanding: Number(row.outstanding) / scale,
        receivables: Math.round(Number(row.receivables) * scale) / scale,
        paid: (Number(row.direct_paid) + Math.round(Number(row.marketplace_paid) * scale)) / scale,
        openCount: Number(row.open_count),
        unknownCount: Number(row.unknown_count),
        overdue: Number(row.overdue) / scale,
      };
    });
    return { rows, hasMore: false, offset: 0, limit: rows.length };
  }

  async receipts(input: DocumentWindow): Promise<DocumentPage<ReceiptRecord>> {
    this.require(permissions.receiptsView);
    const scope = await this.window(input);
    const result = await this.db
      .prepare(
        [
          "SELECT payload_json, business_date FROM receipts WHERE tenant_id=? AND business_date BETWEEN ? AND ?",
          "AND",
          scope.branches,
          "ORDER BY business_date DESC, created_at DESC, id DESC LIMIT ? OFFSET ?",
        ].join(" "),
      )
      .bind(
        this.actor.tenantId,
        scope.from,
        scope.to,
        ...scope.branchIds,
        scope.limit + 1,
        scope.offset,
      )
      .all<DocumentRow>();
    return this.page(result.results ?? [], scope);
  }

  private invoiceBalance(row: DocumentRow): InvoiceBalance | undefined {
    if (!row.currency) return undefined;
    const scale = 10 ** minorDigits(row.currency);
    return {
      currency: row.currency,
      customerDue: row.customer_due_minor == null ? null : Number(row.customer_due_minor) / scale,
      receivable:
        row.provider_due_major == null
          ? null
          : Math.round(Number(row.provider_due_major) * scale) / scale,
      paid:
        row.marketplace_paid_major == null || row.direct_paid_minor == null
          ? null
          : (Number(row.direct_paid_minor) +
              Math.round(Number(row.marketplace_paid_major) * scale)) /
            scale,
    };
  }

  private page<T extends { businessDate?: string }>(
    rows: DocumentRow[],
    scope: { limit: number; offset: number },
  ): DocumentPage<T> {
    return {
      rows: rows.slice(0, scope.limit).flatMap((row): T[] => {
        const payload = parsePayload<T>(row.payload_json);
        // Older payloads lack the business date; the column holds the
        // cutoff-adjusted day the record was selected by.
        return payload
          ? [
              {
                ...payload,
                businessDate: payload.businessDate || row.business_date,
                ...(row.collection_status
                  ? { collectionStatus: row.collection_status, balance: this.invoiceBalance(row) }
                  : {}),
              },
            ]
          : [];
      }),
      hasMore: rows.length > scope.limit,
      offset: scope.offset,
      limit: scope.limit,
    };
  }
}

export async function handleDocumentsApi(
  request: Request,
  env: SerametEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(BASE_PATH)) return null;
  if (request.method !== "GET") throw new SerametHttpError(405, "Documents are read-only here.");
  const actor = await authenticateSerametRequest(request, env);
  if (!env.SERAMET_DB)
    throw new ServerOperationError("DATABASE_UNAVAILABLE", 503, "Document database unavailable");
  const service = new DocumentListService(env.SERAMET_DB, actor);
  const param = (name: string) => url.searchParams.get(name)?.trim() || undefined;
  const branchId = param("branchId");
  const window: DocumentWindow = {
    from: param("from") ?? "",
    to: param("to") ?? "",
    ...(branchId ? { branchId } : {}),
    limit: Number(param("limit") ?? "100"),
    offset: Number(param("offset") ?? "0"),
  };
  let page: DocumentPage<unknown>;
  switch (url.pathname.slice(BASE_PATH.length)) {
    case "invoices":
      page = await service.invoices({
        ...window,
        status: (param("status") ?? "all") as InvoiceStatusFilter,
      });
      break;
    case "invoice-overview":
      page = await service.invoiceOverview(window);
      break;
    case "receipts":
      page = await service.receipts(window);
      break;
    default:
      throw new SerametHttpError(404, "Unknown document list");
  }
  return new Response(JSON.stringify({ ok: true, ...page }), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
