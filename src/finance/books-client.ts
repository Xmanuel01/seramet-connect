import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getSerametAccessToken } from "@/lib/access-token";
import type {
  MonthCloseCheck,
  MonthCloseRecord,
  MonthCloseSnapshot,
} from "@/finance/period-close-service";
import type { PayrollLine, PaymentSource, StaffAdvance } from "@/finance/payroll-ledger-service";

export type MonthCloseReview = {
  month: string;
  start: string;
  end: string;
  branchName: string;
  record: MonthCloseRecord | null;
  checks: MonthCloseCheck[];
  canClose: boolean;
  snapshot: MonthCloseSnapshot;
};

export type PayrollMonth = {
  month: string;
  currency: string;
  run: {
    status: "APPROVED" | "PAID";
    grossMinor: number;
    deductionsMinor: number;
    advancesMinor: number;
    netMinor: number;
    lines: PayrollLine[];
    approvedBy: string;
    approvedAt: string;
    paidBy: string | null;
    paidAt: string | null;
    paymentSource: PaymentSource | null;
    paymentReference: string | null;
  } | null;
  preview: PayrollLine[] | null;
  advances: StaffAdvance[];
};

/** Month close and payroll requests, scoped to the signed-in restaurant and branch. */
export async function booksRequest<T>(
  path: string,
  scope: { tenantId: string; branchId: string; userId: string },
  init: { method?: "GET" | "POST"; body?: Record<string, unknown> } = {},
): Promise<T> {
  const token = getSerametAccessToken();
  const response = await authenticatedFetch(path, {
    method: init.method ?? "GET",
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "x-seramet-tenant-id": scope.tenantId,
      "x-seramet-branch-id": scope.branchId,
      "x-seramet-user-id": scope.userId,
    },
    ...(init.body ? { body: JSON.stringify({ branchId: scope.branchId, ...init.body }) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = (await response.json().catch(() => ({}))) as T & { message?: string };
  if (!response.ok) throw new Error(payload.message ?? "The request didn't go through. Try again.");
  return payload;
}
