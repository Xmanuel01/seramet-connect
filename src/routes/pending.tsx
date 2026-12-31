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
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordDayFilter, RecordFacts, RecordLines, RecordList } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { invoiceDisplayName } from "@/lib/invoice-split";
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

const pendingViews = [
  { key: "Pending", label: "Pending" },
  { key: "Unpaid", label: "Unpaid" },
  { key: "Paid", label: "Paid" },
  { key: "All", label: "All" },
] as const;
type PendingView = (typeof pendingViews)[number]["key"];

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
  const [statusFilter, setStatusFilter] = useState<PendingView>("Pending");
  const [settleInvoice, setSettleInvoice] = useState<BillingRecord | null>(null);
  const [settlementMethod, setSettlementMethod] = useState("");
  const [settlementReference, setSettlementReference] = useState("");
  const [settlementCustomerPhone, setSettlementCustomerPhone] = useState("");
  const [settlementAmount, setSettlementAmount] = useState(0);
  const [receiptPrompt, setReceiptPrompt] = useState<BillingRecord | null>(null);
  const [warning, setWarning] = useState("");
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState("");
  const [settling, setSettling] = useState(false);
  const inFlight = useRef(false);
  const {
    activeTenantId,
    branchId,
    branchRecords,
    currentUser,
    matchesBranch,
    hasPermission,
    timeZone,
  } = useAppContext();
  const { state, loading, mutate, syncFromBackend } = useTransactionEngine();
  const { printCustomerDocument } = useSerametPrintQueue(branchId);
  const canCollect = hasPermission(permissions.paymentsCollect);
  const scope = `${activeTenantId}:${branchId}:${currentUser.id}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  useEffect(() => {
    setSettleInvoice(null);
    setReceiptPrompt(null);
    setWarning("");
    setOpenId("");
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
        [bill.id, invoiceDisplayName(bill.id), bill.customer, ...bill.orderIds].some((field) =>
          field.toLowerCase().includes(needle),
        ),
      )
    : rows;
  const value = rows.reduce((sum, bill) => sum + bill.total - bill.paid, 0);
  const oldest =
    rows
      .filter((bill) => bill.paid < bill.total)
      .map(billBusinessDate)
      .sort()[0] ?? "";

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
      setWarning(result.skipped[0] ?? "No printer is set up for this branch.");
    }
  };

  const openSettle = (invoice: BillingRecord) => {
    if (!canCollect || inFlight.current) return;
    if (invoice.branchId && invoice.branchId !== branchId) {
      setWarning("This invoice is from another branch. Switch to that branch to take the payment.");
      return;
    }
    if (invoice.paymentStatus === "PROVIDER_RECEIVABLE" || appOrderBalance(state, invoice.id)) {
      setWarning("This is a delivery-app order. Take its cash on the Invoices page.");
      return;
    }
    if (!state.bills.some((bill) => bill.id === invoice.id)) {
      setWarning("This invoice is still loading on this till. Try again in a moment.");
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
      throw new Error("You changed branch. Check the payment on the invoice's own branch.");
    const saved = result?.state?.bills.find((bill) => bill.id === invoice.id);
    if (!saved || (result && "offline" in result && result.offline))
      throw new Error("Payment not confirmed. Check the invoice before trying again.");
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
        setWarning("Enter the customer's phone number first.");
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
      setWarning("Payment not confirmed. Check the invoice before trying again.");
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
      setWarning("Payment not confirmed. Check the invoice before trying again.");
    } finally {
      inFlight.current = false;
      setSettling(false);
    }
  };

  const dayOf = (bill: BillingRecord) => formatFilterDate(billBusinessDate(bill), businessToday);
  const statusOf = (bill: BillingRecord) => (
    <Status>{bill.paymentStatus === "PAID" ? "Paid" : bill.status}</Status>
  );
  const settleButton = (bill: BillingRecord, variant: "default" | "primary" = "default") =>
    bill.paymentStatus === "PAID" ? null : (
      <Btn variant={variant} disabled={!canCollect || settling} onClick={() => openSettle(bill)}>
        Settle
      </Btn>
    );

  return (
    <AppShell title="Pending">
      <div className="grid gap-3">
        <TotalsStrip
          loading={!server.rows && loading}
          items={[
            { label: "Invoices", value: rows.length },
            { label: "Still to collect", value: formatMoney(value), warn: value > 0 },
            {
              label: "Oldest unpaid",
              value: oldest ? formatFilterDate(oldest, businessToday) : "None",
            },
          ]}
        />
        {server.error && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning-soft px-4 py-3 text-[13px] text-warning">
            <span>{server.error} Records made on this till are still shown.</span>
            <button type="button" onClick={server.refresh} className="font-semibold underline">
              Retry
            </button>
          </div>
        )}
        <RecordDayFilter
          label="pending invoices"
          placeholder="Invoice, order or customer"
          search={search}
          onSearch={setSearch}
          date={periodDate}
          today={businessToday}
          opensOnAll
          onDate={(date) => {
            setPeriodDate(date ?? "");
            setOpenId("");
          }}
          extra={
            <Btn onClick={exportRows} disabled={!rows.length}>
              Export {rows.length} {rows.length === 1 ? "invoice" : "invoices"}
            </Btn>
          }
        />
        {(server.hasMore || !periodDate) && (
          <p className="text-xs text-muted-foreground">
            {server.hasMore
              ? periodDate
                ? "There are too many invoices on this date to show them all, so totals may be incomplete."
                : "These are the newest invoices only. Pick a date to see the rest."
              : `This shows the last ${RECENT_DOCUMENT_DAYS} days. Pick a date to see older invoices.`}
          </p>
        )}
        <ViewChips
          label="Which invoices"
          views={pendingViews}
          value={statusFilter}
          onChange={(next) => {
            setStatusFilter(next);
            setOpenId("");
          }}
        />
        <RecordList
          loading={!server.rows && loading}
          label="Pending invoices"
          one="invoice"
          rows={visibleRows}
          name={(bill) => invoiceDisplayName(bill.id)}
          openId={openId}
          onOpen={setOpenId}
          columns={[
            { label: "Customer", cell: (bill) => bill.customer, className: "font-medium" },
            { label: "Day", cell: dayOf, className: "num text-muted-foreground" },
            { label: "Status", cell: statusOf },
            {
              label: "To collect",
              cell: (bill) => formatMoney(bill.total - bill.paid),
              right: true,
            },
          ]}
          trailing={(bill) => settleButton(bill)}
          phone={(bill) => ({
            title: bill.customer || invoiceDisplayName(bill.id),
            sub: `${invoiceDisplayName(bill.id)} · ${dayOf(bill)}`,
            amount: formatMoney(bill.total - bill.paid),
            status: statusOf(bill),
          })}
          heading={(bill) => ({
            title: bill.customer || invoiceDisplayName(bill.id),
            description: `${invoiceDisplayName(bill.id)} · ${dayOf(bill)}`,
          })}
          actions={(bill) =>
            bill.paymentStatus === "PAID" ? (
              <Btn variant="primary" onClick={() => printReceipt(bill)}>
                Print receipt
              </Btn>
            ) : (
              settleButton(bill, "primary")
            )
          }
          details={(bill) => (
            <div className="space-y-3 text-[13px]">
              <div className="flex flex-wrap items-center gap-2">
                {statusOf(bill)}
                <span className="text-muted-foreground">{settlementLabel(bill)}</span>
              </div>
              <RecordLines
                lines={bill.lines.map((line) => ({
                  id: line.id,
                  name: line.name,
                  quantity: line.quantity,
                  amount: formatMoney(line.quantity * line.unitPrice),
                }))}
                total={formatMoney(bill.total)}
                extra={[
                  { label: "Paid so far", value: formatMoney(bill.paid) },
                  { label: "Still to collect", value: formatMoney(bill.total - bill.paid) },
                ]}
              />
              <RecordFacts
                facts={[
                  ["Table", bill.table],
                  [bill.orderIds.length === 1 ? "Order" : "Orders", bill.orderIds.join(", ")],
                ]}
              />
            </div>
          )}
          emptyText={
            needle ? "No invoices match this search." : "No pending invoices in this view."
          }
          sheetHidden={Boolean(settleInvoice || receiptPrompt)}
        />
      </div>
      <Dialog
        open={!!settleInvoice}
        onOpenChange={(open) => !open && !inFlight.current && setSettleInvoice(null)}
      >
        <DialogContent className="max-w-[560px] border-border bg-card">
          <DialogHeader>
            <DialogTitle>Settle pending invoice</DialogTitle>
            <DialogDescription>
              {settleInvoice && invoiceDisplayName(settleInvoice.id)} - {settleInvoice?.customer}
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
                      placeholder="Enter the reference"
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
              {receiptPrompt && invoiceDisplayName(receiptPrompt.id)} is paid.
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
              <AlertTriangle className="h-5 w-5 text-warning" /> Check this first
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
