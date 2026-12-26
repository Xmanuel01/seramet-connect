import { plainStatus } from "@/lib/plain-status";
import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { createFileRoute } from "@tanstack/react-router";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { permissions } from "@/platform/permissions";
import { useBusinessToday } from "@/hooks/use-business-today";
import { mergeDocuments, RECENT_DOCUMENT_DAYS, useDocumentList } from "@/lib/use-document-list";
import { appOrderBalance } from "@/payments/app-order-balance";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Chips, Metric, Panel, PanelHead, Status, TD } from "@/components/app/ui";
import { DataTable, SearchInput } from "@/components/app/Tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatMoney } from "@/lib/currency";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useSerametPrintQueue } from "@/hooks/use-seramet-print-queue";
import { billingDocumentToPrintOrder } from "@/lib/print-order-adapter";
import { useAppContext } from "@/lib/app-context";
import { formatFilterDate } from "@/lib/date-filters";
import { type BillingRecord } from "@/lib/transaction-engine";
import {
  SettlementService,
  settlementReferenceLabel,
  providerAttemptKey,
} from "@/payments/settlement-service";
import { getSerametAccessToken } from "@/lib/access-token";
import { recordBusinessDate } from "@/lib/pos-workflow";

export const Route = createFileRoute("/pending")({
  head: () => ({
    meta: [
      { title: "Pending Invoices - Seramet" },
      {
        name: "description",
        content: "Invoices deferred after close or still awaiting settlement.",
      },
    ],
  }),
  component: PendingInvoices,
});

function PendingInvoices() {
  const [periodDate, setPeriodDate] = useState("");
  const [statusFilter, setStatusFilter] = useState<"Pending" | "Unpaid" | "Paid" | "All">(
    "Pending",
  );
  const [settleInvoice, setSettleInvoice] = useState<BillingRecord | null>(null);
  const [settlementMethod, setSettlementMethod] = useState("");
  const [settlementReference, setSettlementReference] = useState("");
  const [settlementCustomerPhone, setSettlementCustomerPhone] = useState("");
  const [settlementAmount, setSettlementAmount] = useState(0);
  const [receiptPrompt, setReceiptPrompt] = useState<BillingRecord | null>(null);
  const [warning, setWarning] = useState("");
  const [search, setSearch] = useState("");
  const [settling, setSettling] = useState(false);
  const inFlight = useRef(false);
  const {
    activeTenantId,
    branch,
    branchId,
    branchLabel,
    branchRecords,
    currentUser,
    isAllBranches,
    matchesBranch,
    hasPermission,
    timeZone,
  } = useAppContext();
  const { state, mutate, syncFromBackend } = useTransactionEngine();
  const { printCustomerDocument } = useSerametPrintQueue(branchId);
  const canCollect = hasPermission(permissions.paymentsCollect);
  const scope = `${activeTenantId}:${branchId}:${currentUser.id}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  useEffect(() => {
    setSettleInvoice(null);
    setReceiptPrompt(null);
    setWarning("");
  }, [scope]);
  const businessToday = useBusinessToday(
    branchRecords.find((branch) => branch.id === branchId)?.metadata["businessDayCutoffMinutes"],
    timeZone,
  );
  const server = useDocumentList("invoices", periodDate, { status: "all", today: businessToday });
  const settlementService = new SettlementService();
  const settlementMethods = settlementService.listMethods(activeTenantId, branchId);
  const selectedSettlementMethod = settlementMethods.find(
    (method) => method.id === settlementMethod,
  );
  const billBusinessDate = (bill: BillingRecord) => {
    const record = branchRecords.find((candidate) => candidate.id === bill.branchId);
    return recordBusinessDate(
      bill.businessDate,
      bill.issuedAt,
      record?.timezone ?? timeZone,
      branchCutoffMinutes(record),
    );
  };
  const rows = mergeDocuments(server.rows, state.bills)
    .filter((bill) => matchesBranch(bill.branchId ?? bill.branch))
    .filter((bill) => !["VOID", "MERGED", "SPLIT"].includes(bill.status))
    .filter((bill) => !periodDate || billBusinessDate(bill) === periodDate)
    .filter((bill) => {
      if (statusFilter === "Paid") return bill.paymentStatus === "PAID";
      if (statusFilter === "Unpaid")
        return ["UNPAID", "PARTIAL"].includes(bill.paymentStatus) && bill.status !== "PENDING";
      if (statusFilter === "Pending")
        return bill.paid < bill.total && ["UNPAID", "PARTIAL"].includes(bill.paymentStatus);
      return (
        bill.status === "PENDING" ||
        bill.paymentStatus === "UNPAID" ||
        bill.paymentStatus === "PAID" ||
        bill.paymentStatus === "PARTIAL"
      );
    });
  const needle = search.trim().toLowerCase();
  const visibleRows = needle
    ? rows.filter((bill) =>
        [bill.id, bill.customer, ...bill.orderIds].some((field) =>
          field.toLowerCase().includes(needle),
        ),
      )
    : rows;
  const value = rows.reduce((sum, bill) => sum + bill.total - bill.paid, 0);
  const oldest =
    rows
      .filter((bill) => bill.paid < bill.total)
      .map(billBusinessDate)
      .sort()[0] ?? "None";
  const paidCount = rows.filter((bill) => bill.paymentStatus === "PAID").length;

  const settlementLabel = (invoice: BillingRecord) => {
    if (invoice.status === "PENDING") return "Pending";
    const methods = state.payments
      .filter((payment) => payment.invoiceId === invoice.id)
      .map((payment) => plainStatus(payment.method));
    if (methods.length === 0) return invoice.paymentStatus === "PAID" ? "Settled" : "Not settled";
    return Array.from(new Set(methods)).join(" + ");
  };

  const exportRows = () => {
    const headers = [
      "Invoice",
      "Orders",
      "Customer",
      "Issued",
      "Outstanding",
      "Settlement",
      "Status",
    ];
    const csvRows = rows.map((row) => [
      row.id,
      row.orderIds.join(" "),
      row.customer,
      billBusinessDate(row),
      String(row.total - row.paid),
      settlementLabel(row),
      row.paymentStatus === "PAID" ? "Paid" : row.status,
    ]);
    const csv = [headers, ...csvRows]
      .map((line) => line.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(","))
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `pending-invoices-${periodDate || "all"}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  // Sends the receipt to the branch's receipt printer, as Invoices does, instead of
  // printing this screen.
  const printReceipt = (invoice: BillingRecord) => {
    const settled = state.bills.find((bill) => bill.id === invoice.id) ?? invoice;
    const document = billingDocumentToPrintOrder(settled, state, "RECEIPT");
    if (!document) {
      setWarning("This invoice has no payment receipt yet. Print it from Receipts once it syncs.");
      return;
    }
    const result = printCustomerDocument(document, "RECEIPT");
    if (result.jobs.length === 0) {
      setWarning(result.skipped[0] ?? "Printing is not configured for this branch.");
    }
  };

  const openSettle = (invoice: BillingRecord) => {
    if (!canCollect || inFlight.current) return;
    if (invoice.branchId && invoice.branchId !== branchId) {
      setWarning("Switch to the invoice’s original branch before collecting payment.");
      return;
    }
    if (invoice.paymentStatus === "PROVIDER_RECEIVABLE" || appOrderBalance(state, invoice.id)) {
      setWarning(
        "Use Invoices to collect customer payments or reconcile marketplace payouts in Finance.",
      );
      return;
    }
    if (!state.bills.some((bill) => bill.id === invoice.id)) {
      setWarning("Invoice details are still loading. Refresh before collecting payment.");
      return;
    }
    if (invoice.paymentStatus === "PAID") {
      setWarning(`${invoice.id} is already paid.`);
      return;
    }
    setSettleInvoice(invoice);
    setSettlementMethod(
      settlementService.recommendMethod(activeTenantId, invoice, state)?.id ??
        settlementMethods[0]?.id ??
        "",
    );
    setSettlementAmount(invoice.total - invoice.paid);
    setSettlementReference("");
    setSettlementCustomerPhone("");
  };

  const confirmedInvoice = (result: Awaited<ReturnType<typeof mutate>>, invoice: BillingRecord) => {
    if (scopeRef.current !== scope)
      throw new Error("Branch changed. Verify payment in the original branch.");
    const saved = result?.state?.bills.find((bill) => bill.id === invoice.id);
    if (!saved || (result && "offline" in result && result.offline))
      throw new Error("Payment not confirmed. Verify the invoice before retrying.");
    return saved;
  };
  const performSettlement = async () => {
    if (!settleInvoice) return;
    if (settlementMethod === "PENDING") {
      const result = await mutate("markBillPending", {
        invoiceId: settleInvoice.id,
        module: "Pending",
      });
      confirmedInvoice(result, settleInvoice);
      setSettleInvoice(null);
      return;
    }
    if (!Number.isFinite(settlementAmount) || settlementAmount <= 0) {
      setWarning("Enter a settlement amount before settling.");
      return;
    }
    const amount = Math.min(settlementAmount, settleInvoice.total - settleInvoice.paid);
    if (!selectedSettlementMethod || amount <= 0) {
      setWarning("Choose a valid payment method and outstanding amount.");
      return;
    }
    const disposition = selectedSettlementMethod
      ? settlementService.disposition(selectedSettlementMethod)
      : undefined;
    if (disposition === "PROVIDER_INITIATION_REQUIRED" && selectedSettlementMethod) {
      if (selectedSettlementMethod.requiresCustomer && !settlementCustomerPhone.trim()) {
        setWarning("Enter the customer phone before initiating this payment.");
        return;
      }
      const operation =
        selectedSettlementMethod.metadata["providerOperation"] === "QR_PAYMENT" ? "qr" : "prompt";
      const response = await fetch(
        `/api/seramet/payments/${encodeURIComponent(selectedSettlementMethod.code)}/${operation}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(getSerametAccessToken()
              ? { Authorization: `Bearer ${getSerametAccessToken()}` }
              : {}),
            "x-seramet-user-id": currentUser.id,
            "x-seramet-tenant-id": activeTenantId,
            "x-seramet-branch-id": branchId,
          },
          body: JSON.stringify({
            invoiceId: settleInvoice.id,
            amount,
            ...(settlementCustomerPhone.trim()
              ? { customerPhone: settlementCustomerPhone.trim() }
              : {}),
            idempotencyKey: providerAttemptKey(
              state,
              settleInvoice,
              selectedSettlementMethod.id,
              amount,
            ),
          }),
        },
      );
      if (!response.ok) {
        await syncFromBackend();
        if (scopeRef.current !== scope) return;
        const body = (await response.json().catch(() => ({}))) as { message?: string };
        setWarning(body.message ?? "Payment request could not be sent.");
        return;
      }
      await syncFromBackend();
      if (scopeRef.current !== scope) return;
      setWarning("Payment request sent. The invoice stays open until the payment is confirmed.");
      setSettleInvoice(null);
      return;
    }
    let saved: BillingRecord;
    try {
      const result = await mutate("settleInvoice", {
        input: {
          tenantId: activeTenantId,
          invoiceId: settleInvoice.id,
          paymentMethodId: settlementMethod,
          amount,
          reference: settlementReference,
          cashier: currentUser.name,
        },
      });
      saved = confirmedInvoice(result, settleInvoice);
    } catch {
      if (scopeRef.current !== scope) return;
      setSettleInvoice(null);
      setWarning("Payment not confirmed. Verify the invoice before retrying.");
      return;
    }
    if (disposition === "CONFIRMED") {
      if (saved.paymentStatus === "PAID") setReceiptPrompt(saved);
      else
        setWarning(
          `Payment recorded. ${formatMoney(saved.total - saved.paid)} remains outstanding.`,
        );
    } else if (disposition === "AWAITING_VERIFICATION") {
      setWarning("Reference saved. It's marked paid once checked.");
    } else if (disposition === "ON_ACCOUNT") {
      setWarning("Added to the customer's account.");
    }
    setSettleInvoice(null);
  };

  const confirmSettlement = async () => {
    if (!canCollect || !settleInvoice || inFlight.current) return;
    inFlight.current = true;
    setSettling(true);
    try {
      await performSettlement();
    } catch {
      if (scopeRef.current !== scope) return;
      setSettleInvoice(null);
      setWarning("Payment not confirmed. Verify the invoice before retrying.");
    } finally {
      inFlight.current = false;
      setSettling(false);
    }
  };

  return (
    <AppShell
      title="Pending"
      subtitle={branchLabel}
      actions={<Btn onClick={exportRows}>Export</Btn>}
    >
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric label="Pending invoices" value={rows.length} />
        <Metric label="Pending value" value={value} money invert />
        <Metric label="Paid in view" value={paidCount} />
        <Metric label="Branch scope" value={isAllBranches ? "All" : branch} />
      </div>
      {server.error && (
        <div className="mt-4 rounded-md border border-warning/30 bg-warning-soft p-3 text-sm text-warning">
          {server.error} Showing available local records.{" "}
          <button type="button" onClick={server.refresh} className="underline">
            Retry
          </button>
        </div>
      )}
      {(server.hasMore || !periodDate) && (
        <p className="mt-3 text-xs text-muted-foreground">
          {server.hasMore
            ? periodDate
              ? "This date exceeds the document retrieval limit. Totals may be incomplete."
              : "These are the newest records only. Pick a date to see the rest."
            : `All dates shows the last ${RECENT_DOCUMENT_DAYS} days of invoices. Pick a date to see older ones.`}
        </p>
      )}
      <Panel className="mt-4">
        <PanelHead
          title="Pending settlements"
          right={
            <SearchInput
              placeholder="Search pending invoice..."
              value={search}
              onChange={setSearch}
            />
          }
        />
        <div className="px-4 pt-3">
          <Chips
            items={[
              { label: "Scope", value: branchLabel },
              {
                label: "Status",
                value: statusFilter,
                options: ["Pending", "Unpaid", "Paid", "All"],
                selectedOption: statusFilter,
                onOptionChange: (value) => setStatusFilter(value as typeof statusFilter),
                onClear: () => setStatusFilter("All"),
              },
              {
                label: "Period",
                value: formatFilterDate(periodDate),
                dateValue: periodDate,
                onDateChange: setPeriodDate,
                onClear: () => setPeriodDate(""),
              },
              { label: "Oldest", value: oldest },
            ]}
            onClear={() => {
              // Clear all goes back to today; older days show only when picked.
              setStatusFilter("All");
              setPeriodDate(businessToday);
            }}
          />
        </div>
        <DataTable
          cols={[
            "Invoice",
            "Orders",
            "Customer",
            "Issued",
            { l: "Outstanding", r: true },
            "Settlement",
            "Status",
            "Settle",
          ]}
        >
          {visibleRows.map((row) => (
            <tr key={row.id} className="hover:bg-secondary/50">
              <TD className="num font-semibold">{row.id}</TD>
              <TD className="num text-muted-foreground">{row.orderIds.join(", ")}</TD>
              <TD>{row.customer}</TD>
              <TD className="text-muted-foreground">{billBusinessDate(row)}</TD>
              <TD className="num text-right font-semibold">{formatMoney(row.total - row.paid)}</TD>
              <TD>
                <Status>{settlementLabel(row)}</Status>
              </TD>
              <TD>
                <Status>{row.paymentStatus === "PAID" ? "Paid" : row.status}</Status>
              </TD>
              <TD>
                {row.paymentStatus !== "PAID" ? (
                  <Btn disabled={!canCollect || settling} onClick={() => openSettle(row)}>
                    Settle
                  </Btn>
                ) : (
                  <Status>Paid</Status>
                )}
              </TD>
            </tr>
          ))}
          {visibleRows.length === 0 && (
            <tr>
              <TD className="text-muted-foreground" colSpan={8}>
                No pending invoices match this filter.
              </TD>
            </tr>
          )}
        </DataTable>
      </Panel>
      <Dialog
        open={!!settleInvoice}
        onOpenChange={(open) => !open && !inFlight.current && setSettleInvoice(null)}
      >
        <DialogContent className="max-w-[560px] border-border bg-card">
          <DialogHeader>
            <DialogTitle>Settle pending invoice</DialogTitle>
            <DialogDescription>
              {settleInvoice?.id} - {settleInvoice?.customer}
            </DialogDescription>
          </DialogHeader>
          {settleInvoice && (
            <div className="space-y-4">
              <div className="rounded-lg border border-border bg-secondary/50 p-3">
                <div className="flex items-center justify-between text-[13px]">
                  <span className="text-muted-foreground">Outstanding</span>
                  <span className="num text-[20px] font-extrabold">
                    {formatMoney(settleInvoice.total - settleInvoice.paid)}
                  </span>
                </div>
              </div>
              <div>
                <div className="mb-2 text-[12px] font-semibold text-muted-foreground">
                  Settlement method
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {settlementMethods.map((method) => (
                    <button
                      key={method.id}
                      onClick={() => setSettlementMethod(method.id)}
                      className={`rounded-md border px-3 py-2 text-[13px] font-semibold ${settlementMethod === method.id ? "border-primary bg-accent text-accent-foreground" : "border-border hover:bg-secondary"}`}
                    >
                      {method.displayName}
                    </button>
                  ))}
                  <button
                    onClick={() => setSettlementMethod("PENDING")}
                    className={`rounded-md border px-3 py-2 text-[13px] font-semibold ${settlementMethod === "PENDING" ? "border-primary bg-accent text-accent-foreground" : "border-border hover:bg-secondary"}`}
                  >
                    Pending
                  </button>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
                  Amount
                  <input
                    type="number"
                    min={0}
                    value={settlementAmount}
                    onChange={(event) => setSettlementAmount(Number(event.target.value))}
                    className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none"
                  />
                </label>
                {selectedSettlementMethod?.requiresReference && (
                  <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
                    {settlementReferenceLabel(selectedSettlementMethod)}
                    <input
                      maxLength={64}
                      value={settlementReference}
                      onChange={(event) =>
                        setSettlementReference(
                          event.target.value
                            .replace(/[^a-z0-9._/-]/gi, "")
                            .toUpperCase()
                            .slice(0, 64),
                        )
                      }
                      className="h-10 rounded-md border border-border bg-card px-3 text-[13px] uppercase text-foreground outline-none"
                      placeholder="Enter provider reference"
                    />
                  </label>
                )}
                {selectedSettlementMethod?.requiresCustomer &&
                  selectedSettlementMethod.metadata["providerOperation"] === "PAYMENT_PROMPT" && (
                    <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
                      Customer phone
                      <input
                        inputMode="tel"
                        maxLength={16}
                        value={settlementCustomerPhone}
                        onChange={(event) =>
                          setSettlementCustomerPhone(event.target.value.replace(/[^+0-9]/g, ""))
                        }
                        className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none"
                        placeholder="2547XXXXXXXX"
                      />
                    </label>
                  )}
              </div>
              {selectedSettlementMethod?.category === "CREDIT" && (
                <div className="rounded-md bg-info-soft px-3 py-2 text-[12px] font-semibold text-info">
                  Added to the customer's account to collect later.
                </div>
              )}
              {settlementMethod === "PENDING" && (
                <div className="rounded-md bg-warning-soft px-3 py-2 text-[12px] font-semibold text-warning">
                  The invoice stays open to settle later.
                </div>
              )}
              <div className="flex justify-end gap-2 border-t border-border pt-4">
                <Btn disabled={settling} onClick={() => setSettleInvoice(null)}>
                  Cancel
                </Btn>
                <Btn
                  variant="primary"
                  disabled={settling || !canCollect}
                  onClick={confirmSettlement}
                >
                  {settlementMethod === "PENDING" ? "Keep pending" : "Settle invoice"}
                </Btn>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={!!receiptPrompt} onOpenChange={(open) => !open && setReceiptPrompt(null)}>
        <DialogContent className="max-w-[420px] border-border bg-card">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CheckCircle2 className="h-5 w-5 text-success" /> Settlement recorded
            </DialogTitle>
            <DialogDescription>
              {receiptPrompt?.id} has been settled and moved into the paid receipt flow.
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <Btn onClick={() => setReceiptPrompt(null)}>Do not print</Btn>
            <Btn
              variant="primary"
              onClick={() => {
                if (receiptPrompt) printReceipt(receiptPrompt);
                setReceiptPrompt(null);
              }}
            >
              Print receipt
            </Btn>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={!!warning} onOpenChange={(open) => !open && setWarning("")}>
        <DialogContent className="max-w-[420px] border-border bg-card">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-warning" /> Action needed
            </DialogTitle>
            <DialogDescription>{warning}</DialogDescription>
          </DialogHeader>
          <div className="flex justify-end">
            <Btn variant="primary" onClick={() => setWarning("")}>
              OK
            </Btn>
          </div>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
