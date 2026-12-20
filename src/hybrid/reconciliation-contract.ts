import { z } from "zod";
import { RECONCILIATION_VERSION } from "@/hybrid/reconciliation";

/** Wire format of a till's day summary (docs/hybrid/phase-4/FINANCIAL_RECONCILIATION.md). */
const ids = z.array(z.string().min(1).max(200)).max(20_000);
const amounts = z.record(z.string().max(64), z.number().int().safe());

export const daySummarySchema = z
  .object({
    version: z.literal(RECONCILIATION_VERSION),
    branchId: z.string().min(1).max(200),
    businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    counts: amounts,
    money: amounts,
    paymentsByMethod: amounts,
    ids: z
      .object({
        orders: ids,
        invoices: ids,
        payments: ids,
        receipts: ids,
        refunds: ids,
        stockMovements: ids,
        cashMovements: ids,
      })
      .strict(),
    integrity: z
      .object({
        overpaidInvoices: ids,
        unbalancedJournals: ids,
        duplicatePaymentReferences: ids,
      })
      .strict(),
  })
  .strict();

export const reconciliationRequestSchema = z
  .object({
    businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    summary: daySummarySchema,
    pendingCommands: z.number().int().nonnegative(),
    unverifiedReferences: z.number().int().nonnegative(),
  })
  .strict();
