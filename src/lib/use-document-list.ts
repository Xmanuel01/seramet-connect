import { useCallback, useEffect } from "react";
import { changesRecords } from "@/lib/realtime-relevance";
import { queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { useAppContext } from "@/lib/app-context";
import { isAbort, RequestError, userMessage } from "@/lib/user-facing-error";
import type { ReceiptRecord } from "@/lib/transaction-engine";
import type { InvoiceListRow } from "@/lib/invoice-settlement-display";
import type { InvoiceOverview } from "@/lib/invoice-overview";

// Invoice and receipt history for one date range, straight from the server, so
// a list can show before the till's full local copy has loaded.

export type DocumentKind = "invoices" | "receipts" | "invoice-overview";
export type InvoiceListStatus = "all" | "unpaid" | "paid" | "pending" | "receivables";
type Row<K extends DocumentKind> = K extends "invoices"
  ? InvoiceListRow
  : K extends "invoice-overview"
    ? InvoiceOverview
    : ReceiptRecord;

export type DocumentListRequest = {
  tenantId: string;
  /** The signed-in user: what one person may see is never served to the next. */
  userId: string;
  /** Omitted for "all branches". */
  branchId?: string;
  kind: DocumentKind;
  /** The first business date, or the only one when `to` is left out. */
  date: string;
  /** The last business date of a range; defaults to `date`. */
  to?: string;
  status?: InvoiceListStatus;
  limit?: number;
};

export const documentQueryRoot = "document-list";
/** Pages fetched for one day before the list relies on the till's own copy. */
export const MAX_DOCUMENT_PAGES = 10;
/** "All dates" reads this many recent business days from the server, newest first. */
export const RECENT_DOCUMENT_DAYS = 90;

/** The recent days "All dates" covers, ending on `today` (a YYYY-MM-DD business date). */
export function recentDocumentWindow(today: string, days = RECENT_DOCUMENT_DAYS) {
  const end = new Date(`${today}T00:00:00Z`);
  const start = new Date(end.getTime() - (days - 1) * 86_400_000);
  return { from: start.toISOString().slice(0, 10), to: today };
}
const REQUEST_TIMEOUT_MS = 20_000;

async function fetchDocuments<T>(path: string, signal: AbortSignal) {
  const response = await authenticatedFetch(path, {
    credentials: "same-origin",
    signal,
    headers: { Accept: "application/json" },
  });
  const body = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    rows?: T[];
    hasMore?: boolean;
    message?: string;
  };
  if (!response.ok || !body.ok || !Array.isArray(body.rows))
    throw new RequestError(response.ok ? 502 : response.status, body.message ?? "");
  return { rows: body.rows, hasMore: body.hasMore === true };
}

export function documentQueryOptions<T>(
  request: DocumentListRequest,
  fetchPage: (
    path: string,
    signal: AbortSignal,
  ) => Promise<{ rows: T[]; hasMore: boolean }> = fetchDocuments,
) {
  const { tenantId, userId, branchId, kind, date, status = "all", limit = 200 } = request;
  const to = request.to ?? date;
  const period = to === date ? date : `${date}..${to}`;
  return queryOptions({
    queryKey: [documentQueryRoot, tenantId, userId, branchId ?? "ALL", kind, period, status, limit],
    staleTime: 15_000,
    gcTime: 5 * 60_000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: (failures, error) => {
      const httpStatus = error instanceof RequestError ? error.httpStatus : undefined;
      return failures < 1 && (httpStatus === undefined || httpStatus >= 500);
    },
    queryFn: async ({ signal }) => {
      // A stalled connection gives up, so the page can say so and offer a retry.
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
      const rows: T[] = [];
      let hasMore = true;
      try {
        // A busy day can run past one page; read on until the day is complete.
        for (let page = 0; hasMore && page < MAX_DOCUMENT_PAGES; page++) {
          const search = new URLSearchParams({
            from: date,
            to,
            limit: String(limit),
            offset: String(page * limit),
          });
          if (branchId) search.set("branchId", branchId);
          if (kind === "invoices") search.set("status", status);
          const result = await fetchPage(`/api/seramet/documents/${kind}?${search}`, deadline);
          rows.push(...result.rows);
          hasMore = result.hasMore;
        }
      } catch (error) {
        if (!isAbort(error)) console.error(error);
        throw error;
      }
      return { rows, hasMore };
    },
  });
}

/** Invalidate only the signed-in document scope, not every restaurant/user/list
 * retained in the shared query cache. Hidden tabs mark data stale without fetching. */
export function refreshDocumentScope(
  queryClient: QueryClient,
  scope: readonly [string, string, string, DocumentKind],
  hidden: boolean,
) {
  return queryClient.invalidateQueries({
    queryKey: [documentQueryRoot, ...scope],
    refetchType: hidden ? "none" : "active",
  });
}

/**
 * Server rows for one business date, plus the till's own copies of the same
 * records, newest first.
 */
export function mergeDocuments<T extends { id: string; issuedAt?: string }>(
  server: T[] | undefined,
  local: T[],
) {
  if (!server) return local;
  const byId = new Map(server.map((row) => [row.id, row]));
  // The till's copy wins: it may hold changes not yet on the server, or made offline.
  for (const row of local) byId.set(row.id, row);
  return [...byId.values()].sort((a, b) => (b.issuedAt ?? "").localeCompare(a.issuedAt ?? ""));
}

/**
 * One business date of invoices or receipts. When `date` is empty ("all dates") and
 * `today` is given, the last RECENT_DOCUMENT_DAYS business days up to `today` are read
 * instead, so clearing the date still shows past days and not only the till's copy.
 */
export function useDocumentList<K extends DocumentKind>(
  kind: K,
  date: string,
  options: { status?: InvoiceListStatus; enabled?: boolean; today?: string } = {},
) {
  const { activeTenantId, branchId, currentUser, isAllBranches } = useAppContext();
  const queryClient = useQueryClient();
  const isDate = (value: string | undefined): value is string =>
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
  const recent = !date && isDate(options.today) ? recentDocumentWindow(options.today) : null;
  const from = recent?.from ?? date;
  const valid = isDate(from);
  const enabled = valid && options.enabled !== false;
  const branchScope = isAllBranches ? "ALL" : branchId;
  const query = useQuery({
    ...documentQueryOptions<Row<K>>({
      tenantId: activeTenantId,
      userId: currentUser.id,
      ...(isAllBranches ? {} : { branchId }),
      kind,
      date: from,
      ...(recent ? { to: recent.to } : {}),
      ...(options.status ? { status: options.status } : {}),
    }),
    enabled,
    // Live events cover the branch this device follows; other branches in an
    // all-branches view are checked on a timer instead.
    refetchInterval: enabled && isAllBranches ? 30_000 : false,
    refetchIntervalInBackground: false,
  });

  useEffect(() => {
    if (typeof window === "undefined" || !enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void refreshDocumentScope(
          queryClient,
          [activeTenantId, currentUser.id, branchScope, kind],
          document.hidden,
        );
      }, 1_000);
    };
    const live = (event: Event) => {
      if (changesRecords((event as CustomEvent).detail)) refresh();
    };
    window.addEventListener("seramet:realtime", live);
    window.addEventListener("seramet:refresh", refresh);
    return () => {
      window.removeEventListener("seramet:realtime", live);
      window.removeEventListener("seramet:refresh", refresh);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [queryClient, enabled, activeTenantId, currentUser.id, branchScope, kind]);

  const { refetch } = query;
  return {
    rows: valid ? query.data?.rows : undefined,
    hasMore: query.data?.hasMore ?? false,
    error: query.isError
      ? userMessage(query.error, "Couldn't load this day's documents. Try again.")
      : "",
    refresh: useCallback(() => void refetch(), [refetch]),
  };
}
