import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { permissions } from "@/platform/permissions";
import { DocumentEmailDialog } from "@/components/app/DocumentEmailDialog";
import { DevicePrintPreview } from "@/components/app/DevicePrintPreview";
import { SerametPrintService, type PrintJob } from "@/lib/seramet-print-service";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordDayFilter, RecordFacts, RecordLines, RecordList } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { invoiceDisplayName } from "@/lib/invoice-split";
import { plainStatus } from "@/lib/plain-status";
import { formatDate, formatMoney, formatTime } from "@/lib/currency";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useSerametPrintQueue } from "@/hooks/use-seramet-print-queue";
import { useAppContext } from "@/lib/app-context";
import { receiptRecordToPrintOrder } from "@/lib/print-order-adapter";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { recordBusinessDate } from "@/lib/pos-workflow";
import { useBusinessToday } from "@/hooks/use-business-today";
import { UserFacingError, reportError } from "@/lib/user-facing-error";
import { mergeDocuments, RECENT_DOCUMENT_DAYS, useDocumentList } from "@/lib/use-document-list";
import { useReasonPrompt } from "@/components/app/ReasonDialog";

export const Route = createFileRoute("/receipts")({
  head: () => ({
    meta: [
      { title: "Receipts - Seramet" },
      {
        name: "description",
        content:
          "Every receipt issued across tills and branches, with reprint and delivery options.",
      },
      { property: "og:title", content: "Receipts - Seramet" },
      {
        property: "og:description",
        content: "Till receipts with reprint, WhatsApp and email delivery.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Receipts,
});

function Receipts() {
  const [printNotice, setPrintNotice] = useState("");
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [paymentFilter, setPaymentFilter] = useState("All");
  const [askReason, reasonDialog] = useReasonPrompt();
  const [emailReceipt, setEmailReceipt] = useState<{ id: string; scope: string } | null>(null);
  const [preview, setPreview] = useState<{
    id: string;
    scope: string;
    job: PrintJob;
  } | null>(null);
  const {
    activeTenantId,
    branchId,
    branchRecords,
    currentUser,
    matchesBranch,
    hasPermission,
    timeZone,
  } = useAppContext();
  // Opens on today. Until the user picks or clears a date, the date follows the active
  // branch's current business day, across branch switches and the cutoff.
  const [chosenDate, setPeriodDate] = useState<string | null>(null);
  const businessToday = useBusinessToday(
    branchRecords.find((branch) => branch.id === branchId)?.metadata["businessDayCutoffMinutes"],
    timeZone,
  );
  const periodDate = chosenDate ?? businessToday;
  const { state, loading } = useTransactionEngine();
  const scope = `${activeTenantId}:${branchId}:${currentUser.id}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  useEffect(() => {
    setOpenId("");
    setSelectedIds([]);
  }, [scope]);
  const canReprint = hasPermission(permissions.receiptsReprint);
  const printingRef = useRef(false);
  const { configurationError, printCustomerDocument, bridgeConfig } =
    useSerametPrintQueue(branchId);
  const configuration = getConfigurationRepository();
  const businessName = configuration.getTenant(activeTenantId).tradingName;
  const receiptBusinessDate = (receipt: (typeof state.receipts)[number]) => {
    const record = branchRecords.find((candidate) => candidate.id === receipt.branchId);
    return recordBusinessDate(
      receipt.businessDate,
      receipt.issuedAt,
      record?.timezone ?? timeZone,
      branchCutoffMinutes(record),
    );
  };
  // The chosen day comes straight from the server, so the list shows before the
  // till has loaded its full copy; the till's own receipts are merged in by id.
  const server = useDocumentList("receipts", periodDate, { today: businessToday });
  const periodRows = mergeDocuments(server.rows, state.receipts)
    .filter((receipt) => matchesBranch(receipt.branchId ?? receipt.branch))
    .filter((receipt) => !periodDate || receiptBusinessDate(receipt) === periodDate);
  const paymentMethods = Array.from(
    new Set(periodRows.flatMap((receipt) => receipt.paymentBreakdown.map((p) => p.method))),
  ).sort();
  const methodFilter = paymentMethods.includes(paymentFilter as never) ? paymentFilter : "All";
  const needle = search.trim().toLowerCase();
  const rows = periodRows
    .filter(
      (receipt) =>
        methodFilter === "All" ||
        receipt.paymentBreakdown.some((payment) => payment.method === methodFilter),
    )
    .filter(
      (receipt) =>
        !needle ||
        [receipt.id, receipt.orderId, receipt.invoiceId, receipt.cashier, receipt.customer]
          .filter(Boolean)
          .some((field) => field.toLowerCase().includes(needle)),
    );
  const value = rows.reduce((sum, receipt) => sum + receipt.paidAmount, 0);
  const reprints = rows.reduce((sum, receipt) => sum + receipt.reprints.length, 0);

  const printReceipt = async (receiptId: string) => {
    if (!canReprint || printingRef.current) return;
    printingRef.current = true;
    try {
      const reason = await askReason({
        title: "Print a copy of this receipt",
        description: "Copies are logged with their reason.",
        minLength: 12,
        suggestions: [
          "Customer asked for a copy",
          "Original receipt was lost",
          "Printer jammed or faded",
        ],
        confirmLabel: "Print copy",
      });
      if (!reason || scopeRef.current !== scope) return;
      const receipt = rows.find((item) => item.id === receiptId);
      if (!receipt) return;
      if (receipt.branchId && receipt.branchId !== branchId) {
        setPrintNotice("Switch to the receipt’s original branch before printing a copy.");
        return;
      }
      const order = receiptRecordToPrintOrder(receipt, state);
      if (!order) {
        setPrintNotice("This receipt is still loading on this till. Try again in a moment.");
        return;
      }

      const result = printCustomerDocument(order, "RECEIPT", {
        reprintReason: reason,
        authorizationReprintId: crypto.randomUUID(),
      });
      if (result.jobs.length === 0) {
        setPrintNotice(result.skipped[0] ?? "Printing is not configured for this branch.");
        return;
      }
      setPrintNotice("");
      // The print authorization API persists the operator's reprint authorization
      // before returning signed evidence; the bridge never trusts this UI alone.
    } catch (error) {
      if (scopeRef.current === scope)
        setPrintNotice(reportError(error, "Could not queue receipt copy."));
    } finally {
      printingRef.current = false;
    }
  };

  const sendWhatsApp = (receiptId: string) => {
    const receipt = rows.find((row) => row.id === receiptId);
    if (!receipt) return;
    // No number is filled in: the cashier picks the customer's chat in WhatsApp.
    const message = [
      `${businessName} receipt ${receipt.id}`,
      `Order: ${receipt.orderId}`,
      `Paid: ${formatMoney(receipt.paidAmount)}`,
      `Issued: ${formatTime(receipt.issuedAt, undefined, undefined, timeZone)}`,
    ].join("\n");
    window.open(
      `https://wa.me/?text=${encodeURIComponent(message)}`,
      "_blank",
      "noopener,noreferrer",
    );
  };

  const sendEmail = (receiptId: string) => {
    setEmailReceipt({ id: receiptId, scope });
  };

  const receiptContent = (receiptId: string) => {
    const receipt = rows.find((row) => row.id === receiptId);
    if (!receipt) throw new Error("The receipt is no longer available in this branch.");
    const order = receiptRecordToPrintOrder(receipt, state);
    if (!order)
      throw new UserFacingError("This receipt isn't available yet. Refresh and try again.");
    return SerametPrintService.createDocumentJob(
      SerametPrintService.getBranchHardwareProfile(
        receipt.branchId ?? receipt.branch,
        activeTenantId,
      ),
      order,
      "RECEIPT",
    );
  };

  const ticked = rows.filter((row) => selectedIds.includes(row.id));
  const exportRows = (chosen: typeof rows) => {
    const csv = [
      ["Receipt", "Order", "Invoice", "Issued", "Cashier", "Amount", "Methods"],
      ...chosen.map((receipt) => [
        receipt.id,
        receipt.orderId,
        receipt.invoiceId,
        receipt.issuedAt,
        receipt.cashier,
        String(receipt.paidAmount),
        receipt.paymentBreakdown.map((payment) => payment.method).join(" + "),
      ]),
    ]
      .map((line) => line.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(","))
      .join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `receipts-${periodDate || "all"}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  type Receipt = (typeof rows)[number];
  const timeOf = (receipt: Receipt) => {
    const zone = branchRecords.find((branch) => branch.id === receipt.branchId)?.timezone;
    const time = formatTime(
      receipt.issuedAt,
      { hour: "2-digit", minute: "2-digit" },
      undefined,
      zone ?? timeZone,
    );
    return periodDate
      ? time
      : `${formatDate(receipt.issuedAt, { dateStyle: "medium" }, undefined, zone ?? timeZone)} ${time}`;
  };
  const methodsOf = (receipt: Receipt) =>
    [...new Set(receipt.paymentBreakdown.map((payment) => plainStatus(payment.method)))].join(
      " + ",
    );
  const statusOf = (receipt: Receipt) => (
    <Status>{receipt.reprints.length ? "Reprinted" : "Paid"}</Status>
  );
  const showPreview = (receipt: Receipt) => {
    try {
      setPreview({ id: receipt.id, scope, job: receiptContent(receipt.id) });
    } catch (error) {
      setPrintNotice(reportError(error, "Couldn't open the preview. Try again."));
    }
  };
  const actionsFor = (receipt: Receipt) => (
    <div className="grid gap-2">
      <Btn variant="primary" onClick={() => showPreview(receipt)}>
        Preview
      </Btn>
      <Btn disabled={!canReprint} onClick={() => void printReceipt(receipt.id)}>
        Print a copy
      </Btn>
      <div className="grid grid-cols-2 gap-2">
        <Btn onClick={() => sendWhatsApp(receipt.id)}>WhatsApp</Btn>
        <Btn onClick={() => sendEmail(receipt.id)}>Email</Btn>
      </div>
    </div>
  );
  const detailsFor = (receipt: Receipt) => {
    // The items are on the invoice, which the till may not have loaded yet.
    const invoice = state.bills.find((bill) => bill.id === receipt.invoiceId);
    return (
      <div className="space-y-3 text-[13px]">
        <div className="flex flex-wrap gap-2">{statusOf(receipt)}</div>
        {invoice && (
          <RecordLines
            lines={invoice.lines.map((line) => ({
              id: line.id,
              name: line.name,
              quantity: line.quantity,
              amount: formatMoney(line.quantity * line.unitPrice),
            }))}
            total={formatMoney(invoice.total)}
          />
        )}
        <div>
          {receipt.paymentBreakdown.map((payment, index) => (
            <div key={index} className="flex justify-between gap-3 py-1">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {plainStatus(payment.method)}
                {payment.reference && (
                  <span className="block text-[12px] text-muted-foreground">
                    {payment.reference}
                  </span>
                )}
              </span>
              <span className="num shrink-0">{formatMoney(payment.amount)}</span>
            </div>
          ))}
          <div className="mt-1 flex justify-between gap-3 border-t border-border pt-2 font-bold">
            <span>Paid</span>
            <span className="num">{formatMoney(receipt.paidAmount)}</span>
          </div>
        </div>
        <RecordFacts
          facts={[
            ["Customer", receipt.customer],
            ["Cashier", receipt.cashier],
            ["Order", receipt.orderId],
            ["Invoice", receipt.invoiceId && invoiceDisplayName(receipt.invoiceId)],
            ["Change given", receipt.change ? formatMoney(receipt.change) : undefined],
            ["Copies printed", receipt.reprints.length ? `${receipt.reprints.length}` : undefined],
          ]}
        />
      </div>
    );
  };

  return (
    <AppShell title="Receipts">
      <div className="grid gap-3">
        <TotalsStrip
          loading={!server.rows && loading}
          items={[
            {
              label: periodDate === businessToday ? "Receipts today" : "Receipts",
              value: rows.length,
            },
            { label: "Money received", value: formatMoney(value) },
            { label: "Copies printed", value: reprints },
          ]}
        />
        {server.error && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning-soft px-4 py-3 text-[13px] text-warning">
            <span>{server.error} Records made on this till are still shown.</span>
            <button type="button" className="font-semibold underline" onClick={server.refresh}>
              Retry
            </button>
          </div>
        )}
        {(printNotice || configurationError) && (
          <div
            role="status"
            className="rounded-md border border-warning/30 bg-warning-soft px-4 py-3 text-[13px] text-warning"
          >
            Printing unavailable: {printNotice || configurationError}
          </div>
        )}
        <RecordDayFilter
          label="receipts"
          placeholder="Receipt, order, customer or cashier"
          search={search}
          onSearch={setSearch}
          date={periodDate}
          today={businessToday}
          onDate={(date) => {
            setPeriodDate(date);
            setOpenId("");
          }}
          extra={
            <Btn onClick={() => exportRows(rows)} disabled={!rows.length}>
              Export {rows.length} {rows.length === 1 ? "receipt" : "receipts"}
            </Btn>
          }
        />
        {(server.hasMore || !periodDate) && (
          <p className="text-xs text-muted-foreground">
            {server.hasMore
              ? periodDate
                ? "There are too many receipts on this date to show them all, so totals may be incomplete."
                : "These are the newest receipts only. Pick a date to see the rest."
              : `This shows the last ${RECENT_DOCUMENT_DAYS} days. Pick a date to see older receipts.`}
          </p>
        )}
        {paymentMethods.length > 1 && (
          <ViewChips
            label="How it was paid"
            views={[
              { key: "All", label: "All" },
              ...paymentMethods.map((method) => ({
                key: method as string,
                label: plainStatus(method),
              })),
            ]}
            value={methodFilter}
            onChange={(next) => {
              setPaymentFilter(next);
              setOpenId("");
            }}
          />
        )}
        {ticked.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-[13px]">
            <span className="mr-auto font-semibold">{ticked.length} selected</span>
            <Btn variant="primary" onClick={() => exportRows(ticked)}>
              Export selected
            </Btn>
            <Btn onClick={() => setSelectedIds([])}>Clear selection</Btn>
          </div>
        )}
        <RecordList
          loading={!server.rows && loading}
          label="Receipts"
          one="receipt"
          rows={rows}
          name={(receipt) => receipt.id}
          openId={openId}
          onOpen={setOpenId}
          columns={[
            { label: "Customer", cell: (receipt) => receipt.customer, className: "font-medium" },
            { label: "Paid by", cell: methodsOf, className: "text-muted-foreground" },
            { label: "Time", cell: timeOf, className: "num text-muted-foreground" },
            { label: "Status", cell: statusOf },
            { label: "Total", cell: (receipt) => formatMoney(receipt.paidAmount), right: true },
          ]}
          phone={(receipt) => ({
            title: receipt.customer || receipt.id,
            sub: `${receipt.id} · ${timeOf(receipt)} · ${methodsOf(receipt)}`,
            amount: formatMoney(receipt.paidAmount),
            status: statusOf(receipt),
          })}
          heading={(receipt) => ({
            title: receipt.customer || receipt.id,
            description: `${receipt.id} · ${methodsOf(receipt)} · ${timeOf(receipt)}`,
          })}
          details={detailsFor}
          actions={actionsFor}
          selected={selectedIds}
          onSelect={setSelectedIds}
          emptyText={
            periodRows.length
              ? "No receipts match this view."
              : periodDate === businessToday
                ? "No receipts yet today."
                : "No receipts on these dates."
          }
          notice={printNotice}
          sheetHidden={Boolean(preview || emailReceipt)}
        />
      </div>
      {preview?.scope === scope && (
        <Dialog open onOpenChange={(open) => !open && setPreview(null)}>
          <DialogContent className="max-h-[90vh] w-[calc(100vw-2rem)] max-w-[760px] grid-cols-[minmax(0,1fr)] overflow-y-auto border-border bg-card">
            <DialogHeader>
              <DialogTitle>Receipt - {preview.id}</DialogTitle>
            </DialogHeader>
            <DevicePrintPreview job={preview.job} endpoint={bridgeConfig.endpoint} />
            <p className="text-center text-xs text-muted-foreground">
              This shows the original receipt. A printed copy includes a duplicate label.
            </p>
            <Btn onClick={() => setPreview(null)}>Close</Btn>
          </DialogContent>
        </Dialog>
      )}
      {emailReceipt?.scope === scope && (
        <DocumentEmailDialog
          key={`${scope}:${emailReceipt.id}`}
          title={`receipt ${emailReceipt.id}`}
          documentType="RECEIPT"
          recordId={emailReceipt.id}
          close={() => setEmailReceipt(null)}
        />
      )}
      {reasonDialog}
    </AppShell>
  );
}
