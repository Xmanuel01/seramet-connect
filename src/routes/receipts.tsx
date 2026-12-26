import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { createFileRoute } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { permissions } from "@/platform/permissions";
import { DocumentEmailDialog } from "@/components/app/DocumentEmailDialog";
import { DevicePrintPreview } from "@/components/app/DevicePrintPreview";
import { SerametPrintService, type PrintJob } from "@/lib/seramet-print-service";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Chips, Metric, Panel, PanelHead, Status, TD } from "@/components/app/ui";
import { DataTable, SearchInput } from "@/components/app/Tabs";
import { formatMoney, formatTime } from "@/lib/currency";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useSerametPrintQueue } from "@/hooks/use-seramet-print-queue";
import { useAppContext } from "@/lib/app-context";
import { formatFilterDate } from "@/lib/date-filters";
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
    branchLabel,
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
  const { state } = useTransactionEngine();
  const scope = `${activeTenantId}:${branchId}:${currentUser.id}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const canReprint = hasPermission(permissions.receiptsReprint);
  const printingRef = useRef(false);
  const { configurationError, printCustomerDocument, bridgeConfig } =
    useSerametPrintQueue(branchId);
  const configuration = getConfigurationRepository();
  const businessName = configuration.getTenant(activeTenantId).tradingName;
  // Email receipts go out from the business email and WhatsApp links name the business, so
  // digital delivery is only ready once the document identity is set up for this branch.
  const deliveryChannels = (() => {
    try {
      const identity = configuration.getDocumentIdentity(activeTenantId, branchId);
      return [identity.email ? "Email" : "", "WhatsApp"].filter(Boolean);
    } catch {
      return [];
    }
  })();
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

  const exportRows = () => {
    const csv = [
      ["Receipt", "Order", "Invoice", "Issued", "Cashier", "Amount", "Methods"],
      ...rows.map((receipt) => [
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

  return (
    <AppShell
      title="Receipts"
      subtitle={branchLabel}
      actions={
        <Btn onClick={exportRows} disabled={rows.length === 0}>
          Export
        </Btn>
      }
    >
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric label="Receipts" value={rows.length} />
        <Metric label="Value" value={value} money />
        <Metric label="Reprints" value={reprints} note="requires reason" />
        <Metric
          label="Digital delivery"
          value={deliveryChannels.length ? "Ready" : "Not set up"}
          note={
            deliveryChannels.length
              ? deliveryChannels.join(" + ")
              : "Add business contacts in Setup Centre"
          }
        />
      </div>
      {server.error && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning-soft px-4 py-3 text-[13px] text-warning">
          <span>{server.error} Records made on this till are still shown.</span>
          <button type="button" className="font-semibold underline" onClick={server.refresh}>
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
            : `All dates shows the last ${RECENT_DOCUMENT_DAYS} days of receipts. Pick a date to see older ones.`}
        </p>
      )}
      {(printNotice || configurationError) && (
        <div className="mt-4 rounded-md border border-warning/30 bg-warning-soft px-4 py-3 text-[13px] text-warning">
          Printing unavailable: {printNotice || configurationError}
        </div>
      )}
      <Panel className="mt-4">
        <PanelHead
          title="Receipt register"
          right={
            <SearchInput
              placeholder="Search receipt or order..."
              value={search}
              onChange={setSearch}
            />
          }
        />
        <div className="border-b border-border px-4 py-3">
          <Chips
            items={[
              {
                label: "Period",
                value: formatFilterDate(periodDate),
                dateValue: periodDate,
                onDateChange: setPeriodDate,
                onClear: () => setPeriodDate(""),
              },
              { label: "Scope", value: branchLabel },
              {
                label: "Payment",
                value: methodFilter.replaceAll("_", " "),
                options: ["All", ...paymentMethods],
                selectedOption: methodFilter,
                onOptionChange: setPaymentFilter,
              },
            ]}
            onClear={() => {
              // Clear all goes back to today's receipts; older days show only when picked.
              setPeriodDate(null);
              setPaymentFilter("All");
              setSearch("");
            }}
          />
        </div>
        <DataTable
          cols={[
            "Receipt",
            "Order",
            "Invoice",
            "Issued",
            "Cashier",
            { l: "Amount", r: true },
            "Method",
            "Status",
            "Send",
          ]}
        >
          {rows.map((receipt) => (
            <tr key={receipt.id} className="hover:bg-secondary/50">
              <TD className="num font-semibold">{receipt.id}</TD>
              <TD className="num text-muted-foreground">{receipt.orderId}</TD>
              <TD className="num text-muted-foreground">{receipt.invoiceId}</TD>
              <TD className="text-muted-foreground">
                {formatTime(receipt.issuedAt, undefined, undefined, timeZone)}
              </TD>
              <TD>{receipt.cashier}</TD>
              <TD className="num text-right font-semibold">{formatMoney(receipt.paidAmount)}</TD>
              <TD>
                {receipt.paymentBreakdown
                  .map((payment) => payment.method.replaceAll("_", " "))
                  .join(" + ")}
              </TD>
              <TD>
                <Status>{receipt.reprints.length ? "Reprinted" : "Paid"}</Status>
              </TD>
              <TD>
                <div className="flex gap-1.5 text-[12px] font-semibold text-primary">
                  <button
                    onClick={() => {
                      try {
                        const job = receiptContent(receipt.id);
                        setPreview({
                          id: receipt.id,
                          scope,
                          job,
                        });
                      } catch (error) {
                        setPrintNotice(reportError(error, "Couldn't open the preview. Try again."));
                      }
                    }}
                  >
                    Preview
                  </button>
                  <button disabled={!canReprint} onClick={() => void printReceipt(receipt.id)}>
                    Print
                  </button>
                  <button onClick={() => sendWhatsApp(receipt.id)}>WhatsApp</button>
                  <button onClick={() => sendEmail(receipt.id)}>Email</button>
                </div>
              </TD>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <TD className="text-muted-foreground" colSpan={9}>
                {periodRows.length
                  ? "No receipts match the search or payment filter."
                  : "No paid receipts in the selected branch yet."}
              </TD>
            </tr>
          )}
        </DataTable>
      </Panel>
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
