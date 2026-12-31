import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { createFileRoute, Navigate, useNavigate } from "@tanstack/react-router";
import { FileUp, RefreshCcw, Search, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Chips, Metric, Panel, PanelHead, Status, TD, TH } from "@/components/app/ui";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { businessDateForTimestamp } from "@/lib/business-date";
import { formatMinor, majorFromMinor, parseMajorAmount, sumMinor } from "@/payments/money";
import type { SettlementAccountMappings } from "@/payments/reconciliation-engine";
import {
  genericBankStatementAdapter,
  genericSettlementAdapter,
  type NormalizedBankStatementRow,
  type NormalizedSettlementImport,
  type StatementPreview,
} from "@/payments/statement-adapters";
import type { PaymentTransaction } from "@/payments/types";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { cn } from "@/lib/utils";
import { projectFinancialLifecycle } from "@/lib/financial-lifecycle";
import { recordBusinessDate } from "@/lib/pos-workflow";
import { MpesaPrompts, MpesaToMatch } from "@/components/app/MpesaToMatch";
import { mpesaMethodIds } from "@/payments/mpesa-day-summary";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getSerametAccessToken } from "@/lib/access-token";
import { closingPolicy } from "@/payments/daily-closing";
import {
  drawerCashMovementTypes,
  type DrawerCashMovementType,
} from "@/payments/cash-drawer-selection";
import { canUseUnifiedDailyClose } from "@/finance/period-close-review";
import { RequestError, reportError } from "@/lib/user-facing-error";
import { humanize } from "@/finance/finance-labels";
import { OverpaymentsWorkspace } from "@/components/app/OverpaymentsWorkspace";
import { RefundsWorkspace } from "@/components/app/RefundsWorkspace";
import { canAccessPath } from "@/platform/module-access-registry";
import { parseDeliveryAppPayout } from "@/payments/delivery-app-payout-files";
import { appSettlementConnectionId, channelPayoutAccounts } from "@/payments/payout-accounts";
import {
  bankEntryLabel,
  bankImportAccounts,
  resolveBankImportAccount,
  resolveSettlementBankEntry,
  settlementBankCandidates,
} from "@/payments/bank-match-selection";

type SettlementBankChoice = { settlementId: string; bankId: string };

const tabs = [
  { id: "payments", label: "Payments" },
  { id: "overpayments", label: "Overpayments" },
  { id: "settlements", label: "Settlements" },
  { id: "cash-drawers", label: "Cash drawers" },
  { id: "bank", label: "Bank & reconciliation" },
  { id: "refunds", label: "Refunds" },
] as const;
type Tab = (typeof tabs)[number]["id"];
const cashMoveLabels: Record<DrawerCashMovementType, string> = {
  PAID_IN: "Cash in",
  PAID_OUT: "Cash paid out",
  CASH_DROP: "Safe drop",
  PETTY_CASH: "Petty cash",
};
const paymentViews = ["All", "M-Pesa", "Unmatched"] as const;
type PaymentView = (typeof paymentViews)[number];

export const Route = createFileRoute("/payment-control")({
  // Daily closing lives only on Period Close; old ?tab=daily-closing links are sent there.
  validateSearch: (search: Record<string, unknown>): { tab: Tab | "daily-closing" } => ({
    tab:
      search["tab"] === "daily-closing"
        ? "daily-closing"
        : tabs.some((tab) => tab.id === search["tab"])
          ? (search["tab"] as Tab)
          : "payments",
  }),
  head: () => ({ meta: [{ title: "Payments - Seramet" }] }),
  component: PaymentControlCentre,
});

function PaymentControlCentre() {
  const { moduleAccess } = useAppContext();
  const { tab } = Route.useSearch();
  if (tab === "daily-closing") {
    return <Navigate to="/period-close" search={{ tab: "daily" }} replace />;
  }
  if (tab === "refunds" && !canAccessPath(moduleAccess, "/refunds")) {
    return <Navigate to="/payment-control" search={{ tab: "payments" }} replace />;
  }
  return <PaymentControlWorkspace />;
}

function PaymentControlWorkspace() {
  const engine = useTransactionEngine();
  const { state, loading, mutate: mutateTransaction, syncFromBackend } = engine;
  const {
    activeTenantId,
    branchId,
    branchLabel,
    branchRecords,
    currentUser,
    hasPermission,
    moduleAccess,
    permissions: granted,
    isAllBranches,
    platformState,
    timeZone,
  } = useAppContext();
  const { tab } = Route.useSearch();
  const navigate = useNavigate();
  const canClose = canUseUnifiedDailyClose(moduleAccess, granted);
  const setTab = (next: Tab) => void navigate({ to: "/payment-control", search: { tab: next } });
  const openDailyClosing = () => void navigate({ to: "/period-close", search: { tab: "daily" } });
  const [paymentView, setPaymentView] = useState<PaymentView>("All");
  const staffName = (id: string) =>
    platformState.users.find((user) => user.id === id)?.name ??
    state.employees.find((employee) => employee.id === id)?.name ??
    "Staff member";
  const activeBranch = branchRecords.find((candidate) => candidate.id === branchId);
  const activeTimeZone = activeBranch?.timezone ?? timeZone;
  const activeCutoffMinutes = branchCutoffMinutes(activeBranch);
  const currentBusinessDate = businessDateForTimestamp(
    new Date(),
    activeTimeZone,
    activeCutoffMinutes,
  );
  const [periodDate, setPeriodDate] = useState(currentBusinessDate);
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");
  const [selectedTransactionId, setSelectedTransactionId] = useState("");
  // The cashier enters the cash actually counted into the drawer.
  const [openingFloat, setOpeningFloat] = useState("");
  const [manualPaymentId, setManualPaymentId] = useState("");
  const [manualBankId, setManualBankId] = useState("");
  const [matchReason, setMatchReason] = useState("");
  const [matching, setMatching] = useState(false);
  const [manualReason, setManualReason] = useState("");
  const [cashMoveDrawerId, setCashMoveDrawerId] = useState("");
  const [cashMoveType, setCashMoveType] = useState<DrawerCashMovementType>("CASH_DROP");
  const [cashMoveAmount, setCashMoveAmount] = useState("");
  const [cashMoveReason, setCashMoveReason] = useState("");
  const [bankImportAccountId, setBankImportAccountId] = useState("");
  const [settlementBankChoice, setSettlementBankChoice] = useState<SettlementBankChoice | null>(
    null,
  );
  const [bankPreview, setBankPreview] =
    useState<StatementPreview<NormalizedBankStatementRow> | null>(null);
  const [settlementPreview, setSettlementPreview] = useState<
    (StatementPreview<NormalizedSettlementImport> & { layoutName?: string }) | null
  >(null);
  const operations = state.paymentOperations;
  const configuration = getConfigurationRepository();
  // Delivery apps a payout file can come from, whether connected or typed in at the POS.
  const appChannels = configuration
    .listOrderChannels(activeTenantId, false)
    .filter((channel) => channel.channelType === "MARKETPLACE");
  const [settlementAppId, setSettlementAppId] = useState("");
  const settlementApp =
    appChannels.find((channel) => channel.id === settlementAppId) ?? appChannels[0];
  useEffect(() => setPeriodDate(currentBusinessDate), [branchId, currentBusinessDate]);
  useEffect(() => {
    setManualPaymentId("");
    setManualBankId("");
    setMatchReason("");
    setSelectedTransactionId("");
  }, [activeTenantId, branchId, isAllBranches, periodDate]);
  const currency = configuration.getTenant(activeTenantId).defaultCurrency;
  const scoped = useCallback(
    <T extends { tenantId: string; branchId?: string }>(rows: T[]) =>
      rows.filter(
        (row) =>
          row.tenantId === activeTenantId &&
          (isAllBranches || !row.branchId || row.branchId === branchId),
      ),
    [activeTenantId, branchId, isAllBranches],
  );
  const operationBusinessDate = useCallback(
    (timestamp: string, operationBranchId: string) => {
      const record = branchRecords.find((candidate) => candidate.id === operationBranchId);
      return recordBusinessDate(
        undefined,
        timestamp,
        record?.timezone ?? timeZone,
        branchCutoffMinutes(record),
      );
    },
    [branchRecords, timeZone],
  );
  const mpesaMethods =
    paymentView === "M-Pesa" && tab === "payments" ? mpesaMethodIds(activeTenantId) : undefined;
  const transactions = useMemo(
    () =>
      scoped(operations?.transactions ?? [])
        .filter(
          (transaction) =>
            !mpesaMethods ||
            (transaction.branchId === branchId && mpesaMethods.has(transaction.paymentMethodId)),
        )
        .filter(
          (transaction) =>
            !periodDate ||
            operationBusinessDate(transaction.occurredAt, transaction.branchId) === periodDate,
        )
        .filter((transaction) => {
          const term = query.trim().toLowerCase();
          return (
            !term ||
            transaction.id.toLowerCase().includes(term) ||
            transaction.merchantReference.toLowerCase().includes(term) ||
            transaction.customerReference?.toLowerCase().includes(term) ||
            transaction.providerTransactionId?.toLowerCase().includes(term)
          );
        }),
    [
      operationBusinessDate,
      operations?.transactions,
      periodDate,
      query,
      scoped,
      mpesaMethods,
      branchId,
    ],
  );
  const selectedTransaction = transactions.find(
    (transaction) => transaction.id === selectedTransactionId,
  );
  const collections = scoped(operations?.collections ?? []).filter(
    (collection) =>
      !periodDate ||
      operationBusinessDate(collection.collectedAt, collection.branchId) === periodDate,
  );
  const drawers = scoped(operations?.drawerSessions ?? []);
  const bankTransactions = scoped(operations?.bankTransactions ?? []);
  const bankImportOptions = bankImportAccounts(operations?.accounts ?? [], {
    tenantId: activeTenantId,
    ...(isAllBranches ? {} : { branchId }),
  });
  // A choice made under another branch no longer counts once the eligible accounts change.
  const selectedImportAccountId = bankImportOptions.some((row) => row.id === bankImportAccountId)
    ? bankImportAccountId
    : "";
  const settlements = scoped(operations?.settlementBatches ?? []);
  const exceptions = scoped(operations?.exceptions ?? []).filter(
    (exception) => exception.status === "OPEN" || exception.status === "INVESTIGATING",
  );
  const refunds = scoped(operations?.refunds ?? []);
  const matches = useMemo(() => scoped(operations?.matches ?? []), [operations?.matches, scoped]);
  // Index the same approved sides used by reconciliation, without scanning all matches per row.
  const balances = useMemo(() => {
    const paid = new Map<string, number>();
    const applied = new Map<string, number>();
    for (const match of matches) {
      if (match.status !== "APPROVED") continue;
      if (match.leftType === "PAYMENT_TRANSACTION")
        paid.set(match.leftId, sumMinor([paid.get(match.leftId) ?? 0, match.amountMinor]));
      if (match.rightType === "BANK_TRANSACTION")
        applied.set(match.rightId, sumMinor([applied.get(match.rightId) ?? 0, match.amountMinor]));
    }
    return {
      payment: (item: PaymentTransaction) => item.amountMinor - (paid.get(item.id) ?? 0),
      bank: (item: { id: string; amountMinor: number }) =>
        Math.abs(item.amountMinor) - (applied.get(item.id) ?? 0),
    };
  }, [matches]);
  const unmatchedTransactions = transactions.filter(
    (transaction) =>
      balances.payment(transaction) > 0 &&
      ["PENDING", "UNVERIFIED", "VERIFYING", "NOT_FOUND", "AMOUNT_MISMATCH"].includes(
        transaction.status,
      ),
  );
  const cashVarianceMinor = sumMinor(drawers.map((drawer) => drawer.varianceMinor ?? 0));
  const collectedMinor = sumMinor(collections.map((collection) => collection.amountMinor));
  const outstandingReceivables = state.marketplaceReceivables
    .filter(
      (receivable) =>
        receivable.tenantId === activeTenantId &&
        (isAllBranches || receivable.branchId === branchId),
    )
    .reduce((total, receivable) => total + receivable.outstandingAmount, 0);
  const salesToday = majorFromMinor(
    branchRecords
      .filter((record) => isAllBranches || record.id === branchId)
      .map((record) =>
        projectFinancialLifecycle(state, {
          tenantId: activeTenantId,
          branchId: record.id,
          businessDate: periodDate,
          currency,
          timeZone: record.timezone ?? timeZone,
          businessDayCutoffMinutes: branchCutoffMinutes(record),
        }),
      )
      .reduce((total, projection) => total + projection.settledMinor, 0),
    currency,
  );

  const runMutation = (label: string, action: string, payload: unknown) => {
    void mutateTransaction(action, payload)
      .then(() => setNotice(label))
      .catch((error) => setNotice(reportError(error, "That didn't save. Try again.")));
  };

  // Asks Safaricom about one unanswered prompt and reports the outcome in plain words.
  const checkPrompt = async (intentId: string) => {
    const token = getSerametAccessToken();
    const response = await authenticatedFetch("/api/seramet/payments/prompts/check", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "x-seramet-tenant-id": activeTenantId,
        "x-seramet-user-id": currentUser.id,
        "x-seramet-branch-id": branchId,
      },
      body: JSON.stringify({ intentId }),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      message?: string;
      results?: Array<{ outcome: string; reason?: string }>;
    };
    if (!response.ok) throw new RequestError(response.status, payload.message ?? "");
    await syncFromBackend();
    const result = payload.results?.[0];
    if (!result) return "Nothing to check; the prompt already finished";
    if (result.outcome === "FAILED") return result.reason ?? "The payment was not completed";
    if (result.outcome === "PAID_AWAITING_RECEIPT")
      return "Safaricom says paid; waiting for the receipt";
    if (result.outcome === "WAITING") return "Still waiting for the customer";
    return result.reason ?? "Safaricom did not answer; try again shortly";
  };

  const currentPeriod = periodDate === currentBusinessDate;
  const runAutomaticMatching = async () => {
    if (!currentPeriod || matching) return;
    setMatching(true);
    try {
      await mutateTransaction("automaticPaymentMatching", {
        input: {
          tenantId: activeTenantId,
          ...(isAllBranches ? {} : { branchId }),
          businessDate: periodDate,
        },
      });
      setNotice("Automatic matching completed. Ambiguous records remain in review.");
    } catch (error) {
      setNotice(reportError(error, "Matching failed. Try again."));
    } finally {
      setMatching(false);
    }
  };

  const selectManualPayment = (id: string) => {
    if (id === manualPaymentId) return;
    setManualPaymentId(id);
    setManualBankId("");
    setMatchReason("");
  };
  const payment = unmatchedTransactions.find((candidate) => candidate.id === manualPaymentId);
  const eligibleBanks = payment
    ? bankTransactions.filter(
        (item) =>
          !["MATCHED", "IGNORED", "DUPLICATE"].includes(item.status) &&
          balances.bank(item) > 0 &&
          item.currency === payment.currency &&
          (!item.branchId || item.branchId === payment.branchId),
      )
    : [];
  const bank = eligibleBanks.find((candidate) => candidate.id === manualBankId);
  const matchAmount =
    payment && bank ? Math.min(balances.payment(payment), balances.bank(bank)) : 0;
  const session = operations?.reconciliationSessions.find(
    (candidate) =>
      candidate.tenantId === activeTenantId &&
      candidate.type === "PAYMENT" &&
      candidate.businessDate === periodDate &&
      candidate.status !== "REVERSED" &&
      candidate.branchId === (isAllBranches ? undefined : branchId),
  );
  const manuallyMatch = async () => {
    if (!session || !payment || !bank || !matchReason.trim() || matching || !matchAmount) return;
    setMatching(true);
    try {
      await mutateTransaction("manualPaymentMatch", {
        input: {
          tenantId: activeTenantId,
          ...(isAllBranches ? {} : { branchId }),
          sessionId: session.id,
          paymentTransactionId: payment.id,
          bankTransactionId: bank.id,
          amountMinor: matchAmount,
          actor: currentUser.name,
          reason: matchReason.trim(),
        },
      });
      selectManualPayment("");
      setNotice("Manual match recorded with audit and fraud-control history.");
    } catch (error) {
      setNotice(reportError(error, "That didn't save. Try again."));
    } finally {
      setMatching(false);
    }
  };

  const openingFloatMinor = (() => {
    try {
      const minor = parseMajorAmount(openingFloat, currency);
      return minor >= 0 ? minor : null;
    } catch {
      return null;
    }
  })();
  const openDrawer = () => {
    if (openingFloatMinor === null) {
      setNotice("Enter the cash counted into the drawer.");
      return;
    }
    runMutation("Cash drawer opened.", "openPaymentDrawer", {
      input: {
        tenantId: activeTenantId,
        branchId,
        employeeId: currentUser.id,
        openingFloatMinor,
        currency,
        deviceId: `${branchId}-POS`,
        actor: currentUser.name,
      },
    });
  };

  const openDrawers = drawers.filter((drawer) => drawer.status === "OPEN");
  const pendingPayouts = (state.paymentOperations?.cashRequests ?? []).filter(
    (request) =>
      request.status === "PENDING" &&
      request.branchId === branchId &&
      openDrawers.some((drawer) => drawer.id === request.drawerSessionId),
  );
  const cashMoveDrawer =
    openDrawers.find((drawer) => drawer.id === cashMoveDrawerId) ??
    openDrawers.find((drawer) => drawer.employeeId === currentUser.id) ??
    openDrawers[0];
  const cashMoveAmountMinor = (() => {
    if (!cashMoveDrawer) return null;
    try {
      const minor = parseMajorAmount(cashMoveAmount, cashMoveDrawer.baseCurrency);
      return minor > 0 ? minor : null;
    } catch {
      return null;
    }
  })();
  const recordCashMove = () => {
    if (!cashMoveDrawer || cashMoveAmountMinor === null) {
      setNotice("Enter the amount of cash.");
      return;
    }
    if (cashMoveReason.trim().length < 3) {
      setNotice("Say what the cash was for.");
      return;
    }
    void mutateTransaction("recordDrawerCashMovement", {
      drawerSessionId: cashMoveDrawer.id,
      type: cashMoveType,
      amountMinor: cashMoveAmountMinor,
      reason: cashMoveReason.trim(),
    })
      .then(({ state: next }) => {
        const held = (next.paymentOperations?.cashRequests ?? []).some(
          (request) =>
            request.status === "PENDING" &&
            request.drawerSessionId === cashMoveDrawer.id &&
            request.requestedById === currentUser.id &&
            request.amountMinor === cashMoveAmountMinor,
        );
        setNotice(
          held
            ? "Waiting for approval. Don't hand over the cash yet."
            : `${cashMoveLabels[cashMoveType]} recorded.`,
        );
        setCashMoveAmount("");
        setCashMoveReason("");
      })
      .catch((error) => setNotice(reportError(error, "That didn't save. Try again.")));
  };

  const approveDrawer = (drawerId: string) =>
    runMutation("Cash difference approved.", "approveDrawerVariance", {
      input: {
        tenantId: activeTenantId,
        drawerSessionId: drawerId,
        approvedBy: currentUser.name,
        reason: manualReason,
      },
    });

  const handleBankFile = async (file: File) => {
    const source = file.name.toLowerCase().endsWith(".xlsx")
      ? await file.arrayBuffer()
      : await file.text();
    setBankPreview(await genericBankStatementAdapter.parse(source, currency));
  };

  const importBankPreview = () => {
    const accountChoice = resolveBankImportAccount(
      operations?.accounts ?? [],
      { tenantId: activeTenantId, ...(isAllBranches ? {} : { branchId }) },
      selectedImportAccountId || undefined,
    );
    if (accountChoice.kind === "choose") {
      setNotice("Choose which bank account this statement is from, then import.");
      return;
    }
    const bankAccount = accountChoice.kind === "one" ? accountChoice.value : undefined;
    if (!bankPreview?.canPost || !bankAccount) {
      setNotice(
        "Check the statement preview, and set up a bank account in Setup Centre → Payments.",
      );
      return;
    }
    runMutation("Bank statement imported.", "importBankTransactions", {
      input: {
        tenantId: activeTenantId,
        ...(isAllBranches ? {} : { branchId }),
        accountId: bankAccount.id,
        adapterCode: bankPreview.adapterCode,
        rows: bankPreview.recognized,
      },
    });
    setBankPreview(null);
  };

  const handleSettlementFile = async (file: File) => {
    if (!settlementApp) {
      setNotice(
        "Add the delivery app as an order channel in Settings before importing its payouts.",
      );
      return;
    }
    const source = file.name.toLowerCase().endsWith(".xlsx")
      ? await file.arrayBuffer()
      : await file.text();
    const context = {
      connectionId: appSettlementConnectionId(settlementApp),
      currency,
      fileName: file.name,
    };
    // The app's own report first; the Seramet settlement template still works as before.
    const appFile = await parseDeliveryAppPayout(source, context);
    setSettlementPreview(
      appFile.adapterCode === "UNRECOGNISED"
        ? {
            ...(await genericSettlementAdapter.parse(source, context)),
            layoutName: "Seramet template",
          }
        : appFile,
    );
  };

  const importSettlementPreview = () => {
    if (!settlementPreview?.canPost) {
      setNotice("Fix the rows marked in the preview, then import.");
      return;
    }
    runMutation("Settlements imported.", "importSettlementBatches", {
      inputs: settlementPreview.recognized.map((normalized) => ({
        tenantId: activeTenantId,
        ...(isAllBranches ? {} : { branchId }),
        importedBy: currentUser.name,
        normalized,
        ...(settlementApp
          ? {
              alsoMatchConnectionIds: [
                `manual:${settlementApp.id}`,
                ...(settlementApp.deliveryProviderConnectionId
                  ? [settlementApp.deliveryProviderConnectionId]
                  : []),
              ],
            }
          : {}),
      })),
    });
    setSettlementPreview(null);
  };

  const matchSettlement = (settlementId: string) => {
    const settlement = settlements.find((candidate) => candidate.id === settlementId);
    if (!settlement) return;
    const chosenBankId =
      settlementBankChoice?.settlementId === settlementId ? settlementBankChoice.bankId : "";
    const choice = resolveSettlementBankEntry(
      settlement,
      bankTransactions,
      chosenBankId || undefined,
    );
    if (choice.kind === "choose") {
      setSettlementBankChoice({ settlementId, bankId: "" });
      setNotice(
        `${choice.options.length} money-in bank entries have this payout's amount. Pick the right one, then choose Match.`,
      );
      return;
    }
    if (choice.kind === "none") {
      setNotice("No money-in bank entry matches this settlement's amount yet.");
      return;
    }
    const bank = choice.value;
    setSettlementBankChoice(null);
    runMutation("Settlement matched to its bank entry.", "matchSettlementToBank", {
      input: {
        tenantId: activeTenantId,
        settlementBatchId: settlementId,
        bankTransactionId: bank.id,
        actor: currentUser.name,
      },
    });
  };

  const postSettlement = (settlementId: string) => {
    const settlement = settlements.find((candidate) => candidate.id === settlementId);
    const connection = settlement
      ? configuration
          .listConnections(activeTenantId, settlement.branchId)
          .find((candidate) => candidate.id === settlement.connectionId)
      : undefined;
    const app = appChannels.find(
      (channel) => settlement && appSettlementConnectionId(channel) === settlement.connectionId,
    );
    const accountConfig =
      channelPayoutAccounts(app) ?? connection?.configuration["settlementAccounts"];
    if (!isSettlementAccountMappings(accountConfig)) {
      setNotice(
        `Choose the payout accounts for ${app?.displayName ?? "this app"} in Settings, Order channels, then post.`,
      );
      return;
    }
    runMutation(
      "Settlement posted and receivables cleared with a balanced journal.",
      "postSettlement",
      {
        input: {
          tenantId: activeTenantId,
          settlementBatchId: settlementId,
          actor: currentUser.name,
          accounts: accountConfig,
        },
      },
    );
  };

  return (
    <AppShell
      title="Payments"
      subtitle={branchLabel}
      actions={
        <>
          <Btn
            onClick={runAutomaticMatching}
            disabled={!currentPeriod || matching || !hasPermission(permissions.paymentsMatch)}
          >
            <RefreshCcw className="h-4 w-4" /> Match payments
          </Btn>
          <Btn
            variant="primary"
            onClick={openDailyClosing}
            disabled={!canClose || !hasPermission(permissions.reconciliationView)}
          >
            <ShieldCheck className="h-4 w-4" /> Daily closing
          </Btn>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Metric loading={loading} label="Sales today" value={salesToday} money />
        <Metric
          loading={loading}
          label="Collected today"
          value={majorFromMinor(collectedMinor, currency)}
          money
        />
        <Metric
          loading={loading}
          label="Unpaid invoices"
          value={outstandingReceivables}
          money
          invert
        />
        <Metric
          loading={loading}
          label="Unmatched payments"
          value={unmatchedTransactions.length}
          invert
        />
        <Metric
          loading={loading}
          label="Cash difference"
          value={majorFromMinor(cashVarianceMinor, currency)}
          money
          invert
        />
        <Metric
          loading={loading}
          label="Settlements pending"
          value={settlements.filter((item) => !["POSTED", "REVERSED"].includes(item.status)).length}
          invert
        />
      </div>

      <Panel className="mt-4 overflow-hidden">
        <div className="border-b border-border p-3">
          <div className="flex gap-1 overflow-x-auto">
            {tabs
              .filter((item) => item.id !== "refunds" || canAccessPath(moduleAccess, "/refunds"))
              .map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  onClick={() => setTab(item.id)}
                  className={cn(
                    "h-9 shrink-0 rounded-md px-3 text-[12px] font-semibold",
                    tab === item.id ? "bg-primary text-primary-foreground" : "hover:bg-secondary",
                  )}
                >
                  {item.label}
                </button>
              ))}
          </div>
          <div
            className={cn(
              "mt-3 flex-wrap items-center gap-2",
              // Overpayments has its own search, across every day.
              tab === "overpayments" ? "hidden" : "flex",
            )}
          >
            <label className="relative min-w-[220px] flex-1 sm:max-w-sm">
              <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="h-9 w-full rounded-md border border-border bg-card pl-9 pr-3 text-[13px] outline-none"
                placeholder="Search reference or transaction"
              />
            </label>
            <input
              type="date"
              aria-label="Payment business date"
              value={periodDate}
              onChange={(event) => setPeriodDate(event.target.value)}
              className="h-9 rounded-md border border-border bg-card px-3 text-[12px] font-semibold"
            />
          </div>
        </div>
        {tab !== "overpayments" && hasPermission(permissions.paymentsMatch) && (
          <p className="px-3 py-2 text-xs text-muted-foreground">
            {currentPeriod
              ? "Automatic matching includes outstanding entries from earlier dates, regardless of search filters."
              : "Automatic matching is available on the current business date only."}
          </p>
        )}
        {notice && (
          <div className="border-b border-border bg-info-soft px-4 py-2.5 text-[12px] font-semibold text-info">
            {notice}
          </div>
        )}

        {tab === "payments" && (
          <div
            role="group"
            aria-label="Show"
            className="flex gap-1 border-b border-border px-3 py-2"
          >
            {paymentViews.map((view) => (
              <button
                key={view}
                type="button"
                aria-pressed={paymentView === view}
                onClick={() => setPaymentView(view)}
                className={cn(
                  "h-8 rounded-md px-3 text-[12px] font-semibold",
                  paymentView === view
                    ? "bg-secondary"
                    : "text-muted-foreground hover:bg-secondary/60",
                )}
              >
                {view}
                {view === "Unmatched" && unmatchedTransactions.length > 0 && (
                  <span className="ml-1.5 rounded bg-warning-soft px-1.5 text-[11px]">
                    {unmatchedTransactions.length}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {tab === "payments" &&
          (paymentView === "All" || (paymentView === "M-Pesa" && !isAllBranches)) && (
            <div className="grid xl:grid-cols-[minmax(0,1fr)_360px]">
              <TransactionList
                rows={transactions}
                selectedId={selectedTransactionId}
                onSelect={setSelectedTransactionId}
              />
              <PaymentDetails
                transaction={selectedTransaction}
                allocations={operations?.allocations ?? []}
                audit={operations?.auditEvents ?? []}
                methods={configuration.listPaymentMethods(activeTenantId, false)}
              />
            </div>
          )}

        {tab === "payments" &&
          paymentView === "M-Pesa" &&
          (isAllBranches ? (
            <p className="p-6 text-[13px] text-muted-foreground">
              Choose a branch to match its M-Pesa payments.
            </p>
          ) : (
            <>
              <MpesaPrompts
                canCheck={hasPermission(permissions.paymentsCollect)}
                state={state}
                tenantId={activeTenantId}
                branchId={branchId}
                onCheck={checkPrompt}
              />
              <MpesaToMatch
                state={state}
                tenantId={activeTenantId}
                branchId={branchId}
                canMatch={hasPermission(permissions.paymentsMatch)}
                onApply={(transactionId, invoiceId) =>
                  runMutation("Payment applied to the bill.", "applyUnallocatedPayment", {
                    transactionId,
                    invoiceId,
                  })
                }
                onKeepRest={(transactionId) =>
                  runMutation("The rest is under Overpayments.", "holdOverpayment", {
                    transactionId,
                  })
                }
              />
            </>
          ))}
        {tab === "payments" && paymentView === "Unmatched" && (
          <div className="grid gap-4 p-4 xl:grid-cols-[minmax(0,1fr)_380px]">
            <div className="min-w-0">
              <h2 className="mb-3 flex items-center gap-1 text-[14px] font-semibold">
                Payments to match
              </h2>
              <TransactionList
                rows={unmatchedTransactions}
                selectedId={manualPaymentId}
                onSelect={selectManualPayment}
              />
            </div>
            <div className="min-w-0 space-y-3 rounded-lg border border-border p-3">
              <div className="text-[13px] font-semibold">Match by hand</div>
              {!session && currentPeriod && (
                <p className="text-xs text-muted-foreground">
                  Run Match payments for this date and branch first.
                </p>
              )}
              <select
                aria-label="Payment to match"
                value={payment?.id ?? ""}
                disabled={matching || !unmatchedTransactions.length}
                onChange={(event) => selectManualPayment(event.target.value)}
                className="h-10 w-full rounded-md border border-border bg-card px-3 text-[12px]"
              >
                <option value="">Select payment</option>
                {unmatchedTransactions.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.id} - {formatMinor(balances.payment(item), item.currency)} remaining
                  </option>
                ))}
              </select>
              <select
                aria-label="Bank transaction to match"
                disabled={matching || !eligibleBanks.length}
                value={bank?.id ?? ""}
                onChange={(event) => {
                  setManualBankId(event.target.value);
                  setMatchReason("");
                }}
                className="h-10 w-full rounded-md border border-border bg-card px-3 text-[12px]"
              >
                <option value="">
                  {payment && !eligibleBanks.length
                    ? "No eligible bank transactions"
                    : "Select bank transaction"}
                </option>
                {eligibleBanks.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.externalTransactionId} - {formatMinor(balances.bank(item), item.currency)}{" "}
                    remaining
                  </option>
                ))}
              </select>
              {payment && bank && (
                <p className="text-sm font-semibold">
                  Amount to match: {formatMinor(matchAmount, payment.currency)}
                </p>
              )}
              <input
                aria-label="Reason for manual match"
                disabled={matching || !bank}
                value={matchReason}
                onChange={(event) => setMatchReason(event.target.value)}
                className="h-10 w-full rounded-md border border-border bg-card px-3 text-[12px]"
                placeholder="Reason (required)"
              />
              <Btn
                variant="primary"
                className="w-full"
                onClick={manuallyMatch}
                disabled={
                  matching ||
                  !session ||
                  !payment ||
                  !bank ||
                  !matchReason.trim() ||
                  !hasPermission(permissions.paymentsMatch)
                }
              >
                {matching ? "Matching..." : "Match"}
              </Btn>
            </div>
          </div>
        )}

        {tab === "overpayments" && (
          <OverpaymentsWorkspace state={state} loading={loading} mutate={mutateTransaction} />
        )}
        {tab === "settlements" && (
          <div className="p-4">
            {appChannels.length > 1 && (
              <label className="mb-2 grid max-w-xs gap-1 text-[12px] font-semibold text-muted-foreground">
                Payout file from
                <select
                  value={settlementApp?.id ?? ""}
                  onChange={(event) => {
                    setSettlementAppId(event.target.value);
                    setSettlementPreview(null);
                  }}
                  className="h-9 rounded-md border border-border bg-card px-2 text-[13px] text-foreground"
                >
                  {appChannels.map((channel) => (
                    <option key={channel.id} value={channel.id}>
                      {channel.displayName}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <ImportBar
              label={`Import ${settlementApp?.displayName ?? "delivery app"} payout file (CSV or Excel)`}
              onFile={handleSettlementFile}
              canPost={Boolean(settlementPreview?.canPost)}
              onPost={importSettlementPreview}
            />
            {settlementPreview && (
              <>
                {settlementPreview.layoutName && (
                  <p className="mt-2 text-[12px] text-muted-foreground">
                    Read as: {settlementPreview.layoutName}
                  </p>
                )}
                <PreviewSummary preview={settlementPreview} />
                {settlementPreview.issues.length > 0 && (
                  <ul className="mt-2 grid gap-1 text-[12px]">
                    {settlementPreview.issues.slice(0, 8).map((issue, index) => (
                      <li
                        key={index}
                        className={issue.severity === "ERROR" ? "text-destructive" : "text-warning"}
                      >
                        Row {issue.row}: {issue.message}
                      </li>
                    ))}
                    {settlementPreview.issues.length > 8 && (
                      <li className="text-muted-foreground">
                        and {settlementPreview.issues.length - 8} more
                      </li>
                    )}
                  </ul>
                )}
              </>
            )}
            <div className="mt-4 grid gap-3">
              {settlements.map((settlement) => (
                <div
                  key={settlement.id}
                  className="grid gap-3 rounded-lg border border-border p-3 md:grid-cols-[minmax(0,1fr)_repeat(3,auto)] md:items-center"
                >
                  <div>
                    <div className="font-semibold">{settlement.externalSettlementId}</div>
                    <div className="text-[12px] text-muted-foreground">
                      {settlement.periodStart.slice(0, 10)} to {settlement.periodEnd.slice(0, 10)} -
                      gross {formatMinor(settlement.grossSalesMinor, settlement.currency)}
                    </div>
                  </div>
                  <div className="num text-[13px] font-semibold">
                    Net {formatMinor(settlement.netExpectedMinor, settlement.currency)}
                  </div>
                  <Status>{humanize(settlement.status)}</Status>
                  <div className="flex flex-wrap gap-2">
                    {settlementBankChoice?.settlementId === settlement.id && (
                      <select
                        aria-label="Bank entry for this payout"
                        value={settlementBankChoice.bankId}
                        onChange={(event) =>
                          setSettlementBankChoice({
                            settlementId: settlement.id,
                            bankId: event.target.value,
                          })
                        }
                        className="h-9 rounded-md border border-border bg-card px-2 text-[13px] text-foreground"
                      >
                        <option value="">Choose the bank entry</option>
                        {settlementBankCandidates(settlement, bankTransactions).map((bank) => (
                          <option key={bank.id} value={bank.id}>
                            {bankEntryLabel(bank)}
                          </option>
                        ))}
                      </select>
                    )}
                    <Btn
                      onClick={() => matchSettlement(settlement.id)}
                      disabled={
                        !hasPermission(permissions.reconciliationManage) ||
                        !["IMPORTED", "MATCHING", "EXCEPTION"].includes(settlement.status)
                      }
                    >
                      Match
                    </Btn>
                    <Btn
                      variant="primary"
                      onClick={() => postSettlement(settlement.id)}
                      disabled={
                        !hasPermission(permissions.settlementsPost) ||
                        settlement.status !== "MATCHED"
                      }
                    >
                      Post
                    </Btn>
                  </div>
                </div>
              ))}
              {!settlements.length && <EmptyLine text="No settlements imported for this day." />}
            </div>
          </div>
        )}

        {tab === "cash-drawers" && (
          <div className="grid gap-4 p-4 xl:grid-cols-[320px_minmax(0,1fr)]">
            <div className="space-y-3 rounded-lg border border-border p-3">
              <div className="text-[13px] font-semibold">Drawer controls</div>
              <MoneyInput
                label="Cash counted into the drawer"
                value={openingFloat}
                onChange={setOpeningFloat}
              />
              <input
                value={manualReason}
                onChange={(event) => setManualReason(event.target.value)}
                className="h-10 w-full rounded-md border border-border bg-card px-3 text-[12px]"
                placeholder="Reason for approving a difference or rejecting a pay-out"
              />
              <Btn
                variant="primary"
                className="w-full"
                onClick={openDrawer}
                disabled={!hasPermission(permissions.cashOpen) || openingFloatMinor === null}
              >
                Open drawer
              </Btn>
              {hasPermission(permissions.cashAdjust) && openDrawers.length > 0 && (
                <div className="space-y-2 border-t border-border pt-3">
                  <div className="flex items-center gap-1 text-[13px] font-semibold">
                    Cash in or out
                  </div>
                  {openDrawers.length > 1 && (
                    <select
                      aria-label="Drawer"
                      value={cashMoveDrawer?.id ?? ""}
                      onChange={(event) => setCashMoveDrawerId(event.target.value)}
                      className="h-10 w-full rounded-md border border-border bg-card px-3 text-[12px]"
                    >
                      {openDrawers.map((drawer) => (
                        <option key={drawer.id} value={drawer.id}>
                          {staffName(drawer.employeeId)}
                        </option>
                      ))}
                    </select>
                  )}
                  <select
                    aria-label="Type of cash movement"
                    value={cashMoveType}
                    onChange={(event) =>
                      setCashMoveType(event.target.value as DrawerCashMovementType)
                    }
                    className="h-10 w-full rounded-md border border-border bg-card px-3 text-[12px]"
                  >
                    {drawerCashMovementTypes.map((type) => (
                      <option key={type} value={type}>
                        {cashMoveLabels[type]}
                      </option>
                    ))}
                  </select>
                  <MoneyInput label="Amount" value={cashMoveAmount} onChange={setCashMoveAmount} />
                  <input
                    aria-label="What the cash was for"
                    value={cashMoveReason}
                    onChange={(event) => setCashMoveReason(event.target.value)}
                    className="h-10 w-full rounded-md border border-border bg-card px-3 text-[12px]"
                    placeholder="What it was for (required)"
                  />
                  <Btn
                    className="w-full"
                    onClick={recordCashMove}
                    disabled={cashMoveAmountMinor === null || cashMoveReason.trim().length < 3}
                  >
                    Record
                  </Btn>
                </div>
              )}
            </div>
            <div className="grid gap-3">
              {pendingPayouts.length > 0 && (
                <div className="grid gap-2 rounded-lg border border-warning/40 bg-warning-soft p-3">
                  <div className="text-[13px] font-semibold">Waiting for approval</div>
                  {pendingPayouts.map((request) => (
                    <div
                      key={request.id}
                      className="grid gap-2 md:grid-cols-[minmax(0,1fr)_auto] md:items-center"
                    >
                      <div className="text-[12px]">
                        <span className="font-semibold">
                          {request.type === "PETTY_CASH" ? "Petty cash" : "Pay out"}{" "}
                          {formatMinor(request.amountMinor, request.currency)}
                        </span>{" "}
                        · {request.reason} · asked by {request.requestedBy}
                      </div>
                      <div className="flex gap-2">
                        <Btn
                          variant="primary"
                          onClick={() =>
                            runMutation("Pay-out approved.", "decideDrawerPayout", {
                              requestId: request.id,
                              decision: "APPROVE",
                            })
                          }
                          disabled={
                            !hasPermission(permissions.cashPayoutApprove) ||
                            request.requestedById === currentUser.id
                          }
                        >
                          Approve
                        </Btn>
                        <Btn
                          variant="danger"
                          onClick={() =>
                            runMutation("Pay-out rejected.", "decideDrawerPayout", {
                              requestId: request.id,
                              decision: "REJECT",
                              reason: manualReason.trim(),
                            })
                          }
                          disabled={
                            !hasPermission(permissions.cashPayoutApprove) ||
                            manualReason.trim().length < 3
                          }
                          title="Write the reason in the reason box first"
                        >
                          Reject
                        </Btn>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {drawers.map((drawer) => (
                <div key={drawer.id} className="rounded-lg border border-border p-3">
                  <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_auto_auto] md:items-center">
                    <div>
                      <div className="font-semibold">{staffName(drawer.employeeId)}</div>
                      <div className="text-[12px] text-muted-foreground">
                        Opened {new Date(drawer.openedAt).toLocaleString()}
                      </div>
                    </div>
                    <Status>{humanize(drawer.status)}</Status>
                    <div className="flex gap-2">
                      {drawer.status === "OPEN" &&
                        closingPolicy(state, activeTenantId, branchId).mode ===
                          "MULTI_CASHIER_SHIFTS" && (
                          <Btn
                            onClick={openDailyClosing}
                            disabled={!canClose || !hasPermission(permissions.cashClose)}
                          >
                            Shift review
                          </Btn>
                        )}
                      {drawer.status === "REVIEW_REQUIRED" && (
                        <Btn
                          variant="primary"
                          onClick={() => approveDrawer(drawer.id)}
                          disabled={!hasPermission(permissions.cashAdjust)}
                        >
                          Approve
                        </Btn>
                      )}
                    </div>
                  </div>
                  <div className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                    {Object.entries(drawer.currencyBalances).map(([currencyCode, balance]) => (
                      <div
                        key={currencyCode}
                        className="rounded-md border border-border bg-secondary/30 p-2.5"
                      >
                        <div className="flex items-center justify-between gap-2 text-[12px]">
                          <span className="font-semibold">{currencyCode}</span>
                          <span className="num font-semibold">
                            {drawer.expectedHidden
                              ? "Expected: counted blind"
                              : `Expected ${formatMinor(balance.expectedCashMinor, currencyCode)}`}
                          </span>
                        </div>
                        {drawer.status === "OPEN" ? (
                          <p className="mt-2 text-xs text-muted-foreground">
                            Counted in the closing review.
                          </p>
                        ) : (
                          <div className="num mt-2 flex justify-between gap-2 text-[11px]">
                            <span>
                              Counted {formatMinor(balance.countedCashMinor ?? 0, currencyCode)}
                            </span>
                            <span
                              className={cn(
                                "font-semibold",
                                (balance.varianceMinor ?? 0) !== 0 && "text-destructive",
                              )}
                            >
                              Variance {formatMinor(balance.varianceMinor ?? 0, currencyCode)}
                            </span>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              {!drawers.length && <EmptyLine text="No cash drawers opened on this day." />}
            </div>
          </div>
        )}

        {tab === "bank" && (
          <div className="p-4">
            {bankImportOptions.length > 1 && (
              <label className="mb-3 grid max-w-sm gap-1 text-[12px] text-muted-foreground">
                Bank account this statement is from
                <select
                  value={selectedImportAccountId}
                  onChange={(event) => setBankImportAccountId(event.target.value)}
                  className="h-9 rounded-md border border-border bg-card px-2 text-[13px] text-foreground"
                >
                  <option value="">Choose a bank account</option>
                  {bankImportOptions.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.code} {account.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <ImportBar
              label="Import bank statement (CSV or Excel)"
              onFile={handleBankFile}
              canPost={Boolean(bankPreview?.canPost)}
              onPost={importBankPreview}
            />
            {bankPreview && <PreviewSummary preview={bankPreview} />}
            <div className="mt-4">
              <BankRows rows={bankTransactions} />
            </div>
          </div>
        )}

        {tab === "refunds" && canAccessPath(moduleAccess, "/refunds") && (
          <div className="p-4">
            <RefundsWorkspace
              key={`${activeTenantId}:${branchId}:${currentUser.id}:${isAllBranches}`}
            />
          </div>
        )}

        {tab === "bank" && (
          <div className="grid gap-4 p-4 xl:grid-cols-[minmax(0,1fr)_380px]">
            <div className="grid gap-3">
              {matches.map((match) => (
                <div
                  key={match.id}
                  className="grid gap-2 rounded-lg border border-border p-3 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center"
                >
                  <div>
                    <div className="font-semibold">
                      {match.leftId} to {match.rightId}
                    </div>
                    <div className="text-[12px] text-muted-foreground">{match.reason}</div>
                  </div>
                  <Status>{humanize(match.confidence)}</Status>
                  <Status>{humanize(match.status)}</Status>
                </div>
              ))}
              {!matches.length && (
                <EmptyLine text="No matches yet. Choose Match payments to match them automatically." />
              )}
            </div>
            <div className="space-y-3">
              <div className="text-[13px] font-semibold">Needs review</div>
              {exceptions.map((exception) => (
                <div key={exception.id} className="rounded-lg border border-border p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="font-semibold">{humanize(exception.reason)}</div>
                    <Status>{humanize(exception.severity)}</Status>
                  </div>
                  <p className="mt-1 text-[12px] text-muted-foreground">{exception.detail}</p>
                  <Btn
                    className="mt-3 w-full"
                    onClick={() =>
                      runMutation("Marked as resolved.", "resolveReconciliationException", {
                        input: {
                          tenantId: activeTenantId,
                          exceptionId: exception.id,
                          actor: currentUser.name,
                          resolution: manualReason,
                        },
                      })
                    }
                    disabled={!hasPermission(permissions.reconciliationManage)}
                  >
                    Mark resolved
                  </Btn>
                </div>
              ))}
              <input
                value={manualReason}
                onChange={(event) => setManualReason(event.target.value)}
                className="h-10 w-full rounded-md border border-border bg-card px-3 text-[12px]"
                placeholder="Reason (required)"
              />
            </div>
          </div>
        )}
      </Panel>
    </AppShell>
  );
}

function TransactionList({
  rows,
  selectedId,
  onSelect,
}: {
  rows: PaymentTransaction[];
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  const [limit, setLimit] = useState(100);
  const visible = rows.slice(0, limit);
  if (!rows.length) return <EmptyLine text="No payments match these filters." />;
  return (
    <div className="min-w-0">
      <TransactionCards rows={visible} selectedId={selectedId} onSelect={onSelect} />
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full min-w-[760px]">
          <thead>
            <tr>
              <TH>Transaction</TH>
              <TH>Reference</TH>
              <TH>Direction</TH>
              <TH className="text-right">Amount</TH>
              <TH>Status</TH>
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => (
              <tr
                key={row.id}
                onClick={() => onSelect(row.id)}
                className={cn(
                  "cursor-pointer hover:bg-secondary/50",
                  selectedId === row.id && "bg-accent/60",
                )}
              >
                <TD className="num font-semibold">
                  <button
                    type="button"
                    aria-pressed={selectedId === row.id}
                    className="text-primary hover:underline"
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelect(row.id);
                    }}
                  >
                    {row.id}
                  </button>
                </TD>
                <TD className="num text-muted-foreground">
                  {row.providerTransactionId ?? row.customerReference ?? row.merchantReference}
                </TD>
                <TD>{humanize(row.direction)}</TD>
                <TD className="num text-right font-semibold">
                  {formatMinor(row.amountMinor, row.currency)}
                </TD>
                <TD>
                  <Status>{humanize(row.status)}</Status>
                </TD>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {limit < rows.length && (
        <Btn className="m-3" onClick={() => setLimit((count) => count + 100)}>
          Show more payments ({visible.length} of {rows.length})
        </Btn>
      )}
    </div>
  );
}

function TransactionCards({
  rows,
  selectedId,
  onSelect,
}: {
  rows: PaymentTransaction[];
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="grid gap-3 p-3 md:hidden">
      {rows.map((row) => (
        <button
          key={row.id}
          type="button"
          aria-pressed={selectedId === row.id}
          onClick={() => onSelect(row.id)}
          className={cn(
            "rounded-lg border border-border bg-card p-3 text-left shadow-card",
            selectedId === row.id && "border-primary",
          )}
        >
          <div className="flex justify-between gap-3">
            <span className="num font-semibold">{row.id}</span>
            <Status>{humanize(row.status)}</Status>
          </div>
          <div className="num mt-2 text-[18px] font-bold">
            {formatMinor(row.amountMinor, row.currency)}
          </div>
          <div className="mt-1 text-[12px] text-muted-foreground">
            {row.providerTransactionId ?? row.customerReference ?? row.merchantReference}
          </div>
        </button>
      ))}
    </div>
  );
}

function PaymentDetails({
  transaction,
  allocations,
  audit,
  methods,
}: {
  transaction: PaymentTransaction | undefined;
  allocations: Array<{
    paymentTransactionId: string;
    invoiceId: string;
    amountMinor: number;
    currency: string;
  }>;
  audit: Array<{ recordId: string; action: string; detail: string; createdAt: string }>;
  methods: Array<{ id: string; displayName: string }>;
}) {
  return (
    <aside className="border-t border-border p-4 xl:border-l xl:border-t-0">
      <PanelHead title="Payment details" />
      {transaction ? (
        <div className="space-y-4 pt-4">
          <div className="grid grid-cols-2 gap-2 text-[12px]">
            <Detail
              label="Method"
              value={
                methods.find((item) => item.id === transaction.paymentMethodId)?.displayName ??
                transaction.paymentMethodId
              }
            />
            <Detail label="Status" value={humanize(transaction.status)} />
            <Detail label="Invoice or order" value={transaction.merchantReference} />
            <Detail
              label="Amount"
              value={formatMinor(transaction.amountMinor, transaction.currency)}
            />
            {Number(transaction.metadata["overpaymentMinor"] ?? 0) > 0 && (
              <Detail
                label="Above the bill"
                value={formatMinor(
                  Number(transaction.metadata["overpaymentMinor"]),
                  transaction.currency,
                )}
              />
            )}
            {transaction.currencyEvidence && (
              <>
                <Detail
                  label="Tender received"
                  value={formatMinor(
                    transaction.currencyEvidence.tenderAmountMinor,
                    transaction.currencyEvidence.tenderCurrency,
                  )}
                />
                <Detail
                  label="Applied in main currency"
                  value={formatMinor(
                    transaction.currencyEvidence.baseAmountMinor,
                    transaction.currencyEvidence.baseCurrency,
                  )}
                />
                <Detail
                  label="Exchange rate"
                  value={`${transaction.currencyEvidence.rateNumerator}/${transaction.currencyEvidence.rateDenominator}`}
                />
              </>
            )}
          </div>
          <div>
            <div className="mb-2 text-[11px] font-bold uppercase text-muted-foreground">
              Allocations
            </div>
            {allocations
              .filter((item) => item.paymentTransactionId === transaction.id)
              .map((item) => (
                <div
                  key={item.invoiceId}
                  className="flex justify-between border-t border-border py-2 text-[12px]"
                >
                  <span>{item.invoiceId}</span>
                  <span className="num font-semibold">
                    {formatMinor(item.amountMinor, item.currency)}
                  </span>
                </div>
              ))}
          </div>
          <div>
            <div className="mb-2 text-[11px] font-bold uppercase text-muted-foreground">
              Audit timeline
            </div>
            {audit
              .filter((item) => item.recordId === transaction.id)
              .map((item) => (
                <div
                  key={`${item.action}-${item.createdAt}`}
                  className="border-l-2 border-border py-1 pl-3 text-[12px]"
                >
                  <div className="font-semibold">{item.action.replaceAll("_", " ")}</div>
                  <div className="text-muted-foreground">{item.detail}</div>
                </div>
              ))}
          </div>
        </div>
      ) : (
        <EmptyLine text="Choose a payment to see its details." />
      )}
    </aside>
  );
}

function BankRows({
  rows,
}: {
  rows: Array<{
    id: string;
    externalTransactionId: string;
    date: string;
    description: string;
    amountMinor: number;
    currency: string;
    status: string;
  }>;
}) {
  return (
    <div className="grid gap-3">
      {rows.map((row) => (
        <div
          key={row.id}
          className="grid gap-2 rounded-lg border border-border p-3 md:grid-cols-[minmax(0,1fr)_auto_auto] md:items-center"
        >
          <div>
            <div className="font-semibold">{row.externalTransactionId}</div>
            <div className="text-[12px] text-muted-foreground">
              {new Date(row.date).toLocaleDateString()} - {row.description}
            </div>
          </div>
          <span className="num font-semibold">{formatMinor(row.amountMinor, row.currency)}</span>
          <Status>{humanize(row.status)}</Status>
        </div>
      ))}
      {!rows.length && <EmptyLine text="No bank entries imported yet." />}
    </div>
  );
}

function ImportBar({
  label,
  onFile,
  canPost,
  onPost,
}: {
  label: string;
  onFile: (file: File) => Promise<void>;
  canPost: boolean;
  onPost: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-border p-3">
      <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-border bg-card px-3 text-[12px] font-semibold hover:bg-secondary">
        <FileUp className="h-4 w-4" />
        {label}
        <input
          type="file"
          accept=".csv,.xlsx"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void onFile(file);
            event.currentTarget.value = "";
          }}
        />
      </label>
      <Btn variant="primary" onClick={onPost} disabled={!canPost}>
        Import recognized rows
      </Btn>
    </div>
  );
}

function PreviewSummary({ preview }: { preview: StatementPreview<unknown> }) {
  return (
    <div className="mt-3 grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-4">
      <Detail label="Ready to import" value={String(preview.recognized.length)} />
      <Detail label="Duplicates" value={String(preview.duplicates.length)} />
      <Detail label="Not recognised" value={String(preview.unknown.length)} />
      <Detail
        label="Errors"
        value={String(preview.issues.filter((item) => item.severity === "ERROR").length)}
      />
    </div>
  );
}

function MoneyInput({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
      {label}
      <input
        inputMode="decimal"
        value={value}
        onChange={(event) => onChange(event.target.value.replace(/[^0-9.]/g, ""))}
        className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground"
      />
    </label>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-secondary/60 p-2">
      <div className="text-[10px] font-bold uppercase text-muted-foreground">{label}</div>
      <div className="mt-1 break-words font-semibold">{value}</div>
    </div>
  );
}
function EmptyLine({ text }: { text: string }) {
  return (
    <div className="rounded-lg border border-dashed border-border p-6 text-center text-[12px] text-muted-foreground">
      {text}
    </div>
  );
}
function isSettlementAccountMappings(value: unknown): value is SettlementAccountMappings {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return [
    "bankAccountId",
    "marketplaceReceivableAccountId",
    "commissionExpenseAccountId",
    "serviceFeeExpenseAccountId",
    "deliveryAdjustmentAccountId",
    "promotionExpenseAccountId",
    "refundExpenseAccountId",
    "taxAdjustmentAccountId",
    "otherAdjustmentAccountId",
  ].every((key) => typeof record[key] === "string" && Boolean(record[key]));
}
