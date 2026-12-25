import { useMemo, useState } from "react";
import { Banknote } from "lucide-react";
import { Btn } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatMoney } from "@/lib/currency";
import type { TransactionState } from "@/lib/transaction-engine";
import { reportError } from "@/lib/user-facing-error";
import { permissions } from "@/platform/permissions";
import type { PermissionCode } from "@/platform/types";
import { drawerForCashSale, type DrawerCashMovementType } from "@/payments/cash-drawer-selection";
import { cashControls, closingPolicy } from "@/payments/daily-closing";
import { majorFromMinor, parseMajorAmount } from "@/payments/money";
import type { CashDrawerSession, CashPayoutRequest } from "@/payments/types";

type Mutate = (action: string, payload: unknown) => Promise<{ state: TransactionState }>;
type DecideWithPin = (input: {
  requestId: string;
  decision: "APPROVE" | "REJECT";
  reason?: string;
  identifier: string;
  pin: string;
}) => Promise<TransactionState>;

const moveLabels: Record<DrawerCashMovementType, string> = {
  CASH_DROP: "Safe drop",
  PAID_OUT: "Pay out",
  PETTY_CASH: "Petty cash",
  PAID_IN: "Add cash",
};
const moveHints: Record<DrawerCashMovementType, string> = {
  CASH_DROP: "Cash taken from the drawer to the safe.",
  PAID_OUT: "Cash paid to someone, e.g. a supplier or delivery.",
  PETTY_CASH: "Small shop expenses paid from the drawer.",
  PAID_IN: "Change or cash brought into the drawer.",
};

function amountMinor(value: string, currency: string, allowZero = false) {
  try {
    const minor = parseMajorAmount(value, currency);
    return minor > 0 || (allowZero && minor === 0) ? minor : null;
  } catch {
    return null;
  }
}

/**
 * The till's cash controls: a start-of-shift float count, a Cash button for safe drops,
 * pay-outs and cash added, an approver's PIN (any role with Approve till pay-outs), and the
 * end-of-shift count.
 * Every rule (who may approve, the float, blind count) is enforced by the server; this only
 * asks the questions at the right moment.
 */
export function TillCash({
  state,
  tenantId,
  branchId,
  currency,
  currentUser,
  hasPermission,
  mutate,
  decidePayoutWithSupervisorPin,
  approvers,
  ready,
}: {
  state: TransactionState;
  tenantId: string;
  branchId: string;
  currency: string;
  currentUser: { id: string; name: string; deviceId?: string };
  hasPermission: (permission: PermissionCode) => boolean;
  mutate: Mutate;
  decidePayoutWithSupervisorPin: DecideWithPin;
  /** Who approves pay-outs here, from the business's roles (payoutApproverLabel). */
  approvers: string;
  /** The till's records have loaded, so a missing drawer really is missing. */
  ready: boolean;
}) {
  const policy = closingPolicy(state, tenantId, branchId);
  const controls = cashControls(policy);
  const money = (minor: number) => formatMoney(majorFromMinor(minor, currency), currency);
  const drawer = useMemo((): CashDrawerSession | undefined => {
    try {
      return drawerForCashSale(state, { tenantId, branchId, cashierId: currentUser.id });
    } catch {
      return undefined;
    }
  }, [branchId, currentUser.id, state, tenantId]);
  const pending = (state.paymentOperations?.cashRequests ?? []).filter(
    (row) => row.status === "PENDING" && row.drawerSessionId === drawer?.id,
  );
  // Approving pay-outs and closing someone else's drawer are separate rights, each given to
  // whichever roles the business chooses.
  const supervisor = hasPermission(permissions.cashPayoutApprove);
  const closesForOthers = hasPermission(permissions.reconciliationApprove);
  const canOpen = hasPermission(permissions.cashOpen);
  const canMove = hasPermission(permissions.cashAdjust);
  const canClose =
    hasPermission(permissions.cashClose) &&
    !!drawer &&
    (policy.mode === "MULTI_CASHIER_SHIFTS"
      ? drawer.employeeId === currentUser.id
      : closesForOthers);

  // "Not now" holds for this browser session, so moving between pages does not ask again.
  const skipKey = `seramet.till.startShift.skip:${tenantId}:${branchId}:${currentUser.id}`;
  const [skippedOpen, setSkippedOpenState] = useState(() => {
    try {
      return typeof window !== "undefined" && window.sessionStorage.getItem(skipKey) === "1";
    } catch {
      return false;
    }
  });
  const setSkippedOpen = (skip: boolean) => {
    setSkippedOpenState(skip);
    try {
      if (skip) window.sessionStorage.setItem(skipKey, "1");
      else window.sessionStorage.removeItem(skipKey);
    } catch {
      /* Storage unavailable: the choice lasts until the page reloads. */
    }
  };
  const [sheet, setSheet] = useState<"closed" | "cash" | "end">("closed");
  // The drawer just counted, shown until the cashier taps Done (it is no longer open).
  const [closedShift, setClosedShift] = useState<CashDrawerSession | null>(null);
  const startOpen = ready && canOpen && !drawer && !skippedOpen && !closedShift;
  if (!canOpen && !canMove && !canClose) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => (drawer ? setSheet("cash") : setSkippedOpen(false))}
        className="relative inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[12px] font-semibold hover:bg-secondary"
        title={drawer ? "Safe drop, pay out, add cash or end shift" : "Start your shift"}
      >
        <Banknote className="h-3.5 w-3.5" />
        {drawer ? "Cash" : "Start shift"}
        {pending.length > 0 && (
          <span className="ml-1 rounded-full bg-warning px-1.5 text-[10px] text-white">
            {pending.length}
          </span>
        )}
      </button>
      <StartShiftDialog
        open={startOpen}
        onSkip={() => setSkippedOpen(true)}
        standardFloatMinor={controls.standardFloatMinor}
        currency={currency}
        money={money}
        onOpen={(openingFloatMinor, openingFloatReason) =>
          mutate("openPaymentDrawer", {
            input: {
              tenantId,
              branchId,
              employeeId: currentUser.id,
              openingFloatMinor,
              currency,
              ...(currentUser.deviceId ? { deviceId: currentUser.deviceId } : {}),
              actor: currentUser.name,
              ...(openingFloatReason ? { openingFloatReason } : {}),
            },
          })
        }
      />
      {drawer && (
        <CashSheet
          open={sheet === "cash"}
          onClose={() => setSheet("closed")}
          onEndShift={() => setSheet("end")}
          canMove={canMove}
          canClose={canClose}
          drawer={drawer}
          pending={pending}
          currentUserId={currentUser.id}
          supervisor={supervisor}
          approvers={approvers}
          approvalLimitMinor={controls.payoutApprovalLimitMinor}
          currency={currency}
          money={money}
          mutate={mutate}
          decidePayoutWithSupervisorPin={decidePayoutWithSupervisorPin}
        />
      )}
      {drawer && canClose && (
        <EndShiftDialog
          open={sheet === "end"}
          onClose={() => setSheet("closed")}
          drawer={drawer}
          blind={!!drawer.expectedHidden}
          currency={currency}
          money={money}
          blocked={pending.length > 0}
          onCount={async (countedByCurrency, varianceReason) => {
            const { state: next } = await mutate("closeCashierShift", {
              drawerSessionId: drawer.id,
              countedByCurrency,
              ...(varianceReason ? { varianceReason } : {}),
            });
            // The shift is over: do not ask straight away for the next one's float.
            setSkippedOpen(true);
            setSheet("closed");
            setClosedShift(
              next.paymentOperations?.drawerSessions.find((row) => row.id === drawer.id) ?? {
                ...drawer,
                countedCashMinor: countedByCurrency[drawer.baseCurrency] ?? 0,
              },
            );
          }}
        />
      )}
      <Dialog open={!!closedShift} onOpenChange={(next) => !next && setClosedShift(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Shift closed</DialogTitle>
            <DialogDescription>Your drawer count is saved.</DialogDescription>
          </DialogHeader>
          {closedShift && (
            <div className="grid gap-1 text-[13px]" role="status">
              <div>
                Counted {money(closedShift.countedCashMinor ?? 0)} · expected{" "}
                {money(closedShift.expectedCashMinor)}
              </div>
              <div>
                {(closedShift.varianceMinor ?? 0) === 0
                  ? "The drawer balances."
                  : `Difference ${money(closedShift.varianceMinor ?? 0)}.`}{" "}
                {closedShift.status === "REVIEW_REQUIRED" &&
                  "Someone who can close the day will review it."}
              </div>
            </div>
          )}
          <DialogFooter>
            <Btn variant="primary" onClick={() => setClosedShift(null)}>
              Done
            </Btn>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function StartShiftDialog({
  open,
  onSkip,
  standardFloatMinor,
  currency,
  money,
  onOpen,
}: {
  open: boolean;
  onSkip: () => void;
  standardFloatMinor: number | undefined;
  currency: string;
  money: (minor: number) => string;
  onOpen: (floatMinor: number, reason?: string) => Promise<unknown>;
}) {
  const [counted, setCounted] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const countedMinor = amountMinor(counted, currency, true);
  const differs =
    standardFloatMinor !== undefined &&
    countedMinor !== null &&
    countedMinor !== standardFloatMinor;
  const submit = async () => {
    if (countedMinor === null || busy) return;
    if (differs && reason.trim().length < 3) {
      setError("Say why this count is different from the usual float.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onOpen(countedMinor, differs ? reason.trim() : undefined);
      setCounted("");
      setReason("");
    } catch (cause) {
      setError(reportError(cause, "The drawer didn't open. Try again."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onSkip()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Start your shift</DialogTitle>
          <DialogDescription>
            Count the cash in the drawer before your first sale.
            {standardFloatMinor !== undefined && ` The float here is ${money(standardFloatMinor)}.`}
          </DialogDescription>
        </DialogHeader>
        <AmountField label="Cash counted in the drawer" value={counted} onChange={setCounted} />
        {differs && (
          <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
            Why is it different from {money(standardFloatMinor!)}?
            <input
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground"
              placeholder="e.g. short of change this morning"
            />
          </label>
        )}
        {error && (
          <p role="alert" className="text-[12px] text-danger">
            {error}
          </p>
        )}
        <DialogFooter>
          <Btn variant="ghost" onClick={onSkip}>
            Not now
          </Btn>
          <Btn variant="primary" onClick={submit} disabled={countedMinor === null || busy}>
            {busy ? "Opening…" : "Open drawer"}
          </Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CashSheet({
  open,
  onClose,
  onEndShift,
  canMove,
  canClose,
  drawer,
  pending,
  currentUserId,
  supervisor,
  approvers,
  approvalLimitMinor,
  currency,
  money,
  mutate,
  decidePayoutWithSupervisorPin,
}: {
  open: boolean;
  onClose: () => void;
  onEndShift: () => void;
  canMove: boolean;
  canClose: boolean;
  drawer: CashDrawerSession;
  pending: CashPayoutRequest[];
  currentUserId: string;
  supervisor: boolean;
  approvers: string;
  approvalLimitMinor: number | undefined;
  currency: string;
  money: (minor: number) => string;
  mutate: Mutate;
  decidePayoutWithSupervisorPin: DecideWithPin;
}) {
  const [type, setType] = useState<DrawerCashMovementType>("CASH_DROP");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const minor = amountMinor(amount, currency);
  const needsApproval =
    (type === "PAID_OUT" || type === "PETTY_CASH") &&
    !supervisor &&
    (!approvalLimitMinor || (minor !== null && minor > approvalLimitMinor));
  const record = async () => {
    if (minor === null || reason.trim().length < 3 || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { state } = await mutate("recordDrawerCashMovement", {
        drawerSessionId: drawer.id,
        type,
        amountMinor: minor,
        reason: reason.trim(),
      });
      const held = (state.paymentOperations?.cashRequests ?? []).some(
        (row) =>
          row.status === "PENDING" &&
          row.drawerSessionId === drawer.id &&
          row.requestedById === currentUserId &&
          row.amountMinor === minor,
      );
      setNotice(
        held
          ? `Waiting for approval by ${approvers}. Don't hand over the cash until it is approved.`
          : `${moveLabels[type]} of ${money(minor)} recorded.`,
      );
      setAmount("");
      setReason("");
    } catch (cause) {
      setError(reportError(cause, "That didn't save. Try again."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Cash</DialogTitle>
          <DialogDescription>
            {drawer.expectedHidden
              ? "Your drawer is open. You count it at the end of your shift."
              : `Expected in the drawer: ${money(drawer.expectedCashMinor)}.`}
          </DialogDescription>
        </DialogHeader>
        {pending.map((request) => (
          <PendingPayout
            key={request.id}
            request={request}
            mine={request.requestedById === currentUserId}
            supervisor={supervisor}
            money={money}
            mutate={mutate}
            decidePayoutWithSupervisorPin={decidePayoutWithSupervisorPin}
          />
        ))}
        {canMove && (
          <div className="grid gap-3">
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Kind of cash">
              {(["CASH_DROP", "PAID_OUT", "PETTY_CASH", "PAID_IN"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={type === option}
                  onClick={() => setType(option)}
                  className={`rounded-md border px-3 py-2 text-left text-[13px] font-semibold ${
                    type === option
                      ? "border-primary bg-accent text-accent-foreground"
                      : "border-border bg-card"
                  }`}
                >
                  {moveLabels[option]}
                </button>
              ))}
            </div>
            <p className="text-[12px] text-muted-foreground">{moveHints[type]}</p>
            <AmountField label="Amount" value={amount} onChange={setAmount} />
            <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
              What it was for
              <input
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground"
                placeholder={type === "CASH_DROP" ? "e.g. midday drop" : "e.g. gas refill"}
              />
            </label>
            {needsApproval && (
              <p className="text-[12px] text-warning">
                Needs approval by {approvers} before you pay.
              </p>
            )}
            <Btn
              variant="primary"
              onClick={record}
              disabled={minor === null || reason.trim().length < 3 || busy}
            >
              {busy ? "Saving…" : needsApproval ? "Ask for approval" : "Record"}
            </Btn>
          </div>
        )}
        {notice && (
          <p role="status" className="text-[12px] text-success">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" className="text-[12px] text-danger">
            {error}
          </p>
        )}
        {canClose && (
          <DialogFooter>
            <Btn onClick={onEndShift} disabled={pending.length > 0}>
              End shift and count
            </Btn>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

function PendingPayout({
  request,
  mine,
  supervisor,
  money,
  mutate,
  decidePayoutWithSupervisorPin,
}: {
  request: CashPayoutRequest;
  mine: boolean;
  supervisor: boolean;
  money: (minor: number) => string;
  mutate: Mutate;
  decidePayoutWithSupervisorPin: DecideWithPin;
}) {
  const [identifier, setIdentifier] = useState("");
  const [pin, setPin] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const act = async (work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
      setPin("");
    } catch (cause) {
      setError(reportError(cause, "That didn't save. Try again."));
    } finally {
      setBusy(false);
    }
  };
  const decide = (decision: "APPROVE" | "REJECT") => {
    const reason = decision === "REJECT" ? rejectReason.trim() : undefined;
    if (decision === "REJECT" && (!reason || reason.length < 3)) {
      setError("Say why it is rejected.");
      return;
    }
    // A supervisor signed in on this till approves as themselves; anyone else's till asks
    // for the supervisor's own code and PIN.
    void act(() =>
      supervisor && !mine
        ? mutate("decideDrawerPayout", {
            requestId: request.id,
            decision,
            ...(reason ? { reason } : {}),
          })
        : decidePayoutWithSupervisorPin({
            requestId: request.id,
            decision,
            ...(reason ? { reason } : {}),
            identifier: identifier.trim(),
            pin,
          }),
    );
  };
  const needPin = !(supervisor && !mine);
  return (
    <div className="grid gap-2 rounded-md border border-warning/40 bg-warning-soft p-3 text-[13px]">
      <div>
        <strong>
          {request.type === "PETTY_CASH" ? "Petty cash" : "Pay out"} {money(request.amountMinor)}
        </strong>{" "}
        waiting for approval
        <div className="text-[12px] text-muted-foreground">
          {request.reason} · asked by {request.requestedBy}
        </div>
      </div>
      {needPin && (
        <div className="grid grid-cols-2 gap-2">
          <input
            aria-label="Approver code or email"
            value={identifier}
            onChange={(event) => setIdentifier(event.target.value)}
            autoComplete="off"
            className="h-10 rounded-md border border-border bg-card px-3"
            placeholder="Approver code"
          />
          <input
            aria-label="Approver PIN"
            value={pin}
            onChange={(event) => setPin(event.target.value.replace(/\D/g, "").slice(0, 6))}
            type="password"
            inputMode="numeric"
            autoComplete="off"
            className="h-10 rounded-md border border-border bg-card px-3"
            placeholder="PIN"
          />
        </div>
      )}
      <input
        aria-label="Reason for rejecting"
        value={rejectReason}
        onChange={(event) => setRejectReason(event.target.value)}
        className="h-9 rounded-md border border-border bg-card px-3 text-[12px]"
        placeholder="Reason, if rejecting"
      />
      <div className="flex flex-wrap gap-2">
        <Btn
          variant="primary"
          onClick={() => decide("APPROVE")}
          disabled={busy || (needPin && (!identifier.trim() || pin.length < 4))}
        >
          Approve
        </Btn>
        <Btn
          variant="danger"
          onClick={() => decide("REJECT")}
          disabled={busy || (needPin && (!identifier.trim() || pin.length < 4))}
        >
          Reject
        </Btn>
        {mine && (
          <Btn
            variant="ghost"
            onClick={() => void act(() => mutate("cancelDrawerPayout", { requestId: request.id }))}
            disabled={busy}
          >
            Cancel request
          </Btn>
        )}
      </div>
      {error && (
        <p role="alert" className="text-[12px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

function EndShiftDialog({
  open,
  onClose,
  drawer,
  blind,
  currency,
  money,
  blocked,
  onCount,
}: {
  open: boolean;
  onClose: () => void;
  drawer: CashDrawerSession;
  blind: boolean;
  currency: string;
  money: (minor: number) => string;
  blocked: boolean;
  onCount: (countedByCurrency: Record<string, number>, varianceReason?: string) => Promise<void>;
}) {
  // The drawer is closed with one count per currency it holds (foreign cash adds a currency).
  const currencies = Object.keys(drawer.currencyBalances ?? {}).sort();
  const drawerCurrencies = currencies.length ? currencies : [drawer.baseCurrency || currency];
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [askReason, setAskReason] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const countedByCurrency = Object.fromEntries(
    drawerCurrencies.map((code) => [code, amountMinor(counted[code] ?? "", code, true)]),
  );
  const complete = Object.values(countedByCurrency).every((value) => value !== null);
  const submit = async () => {
    if (!complete || busy) return;
    setBusy(true);
    setError("");
    try {
      await onCount(
        countedByCurrency as Record<string, number>,
        askReason ? reason.trim() : undefined,
      );
    } catch (cause) {
      const message = reportError(cause, "The shift didn't close. Try again.");
      // The count differs from what the drawer should hold: recount, or say why.
      if (/variance explanation/i.test(message)) {
        setAskReason(true);
        setError("Your count is different from the till's. Count again, or say why it differs.");
      } else setError(message);
    } finally {
      setBusy(false);
    }
  };
  const close = () => {
    setCounted({});
    setReason("");
    setAskReason(false);
    setError("");
    onClose();
  };
  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>End shift</DialogTitle>
          <DialogDescription>
            {blind
              ? "Count all the cash in your drawer and enter the total."
              : drawerCurrencies.length > 1
                ? "Count the cash in each currency and enter the totals."
                : `Expected in the drawer: ${money(drawer.expectedCashMinor)}. Count it and enter the total.`}
          </DialogDescription>
        </DialogHeader>
        <>
          {blocked && (
            <p className="text-[12px] text-warning">
              A pay-out is still waiting for approval. Approve, reject or cancel it first.
            </p>
          )}
          {drawerCurrencies.map((code) => (
            <AmountField
              key={code}
              label={drawerCurrencies.length > 1 ? `Cash counted (${code})` : "Cash counted"}
              value={counted[code] ?? ""}
              onChange={(value) => setCounted((current) => ({ ...current, [code]: value }))}
            />
          ))}
          {askReason && (
            <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
              Why does it differ?
              <input
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground"
              />
            </label>
          )}
          {error && (
            <p role="alert" className="text-[12px] text-danger">
              {error}
            </p>
          )}
        </>
        <DialogFooter>
          <>
            <Btn variant="ghost" onClick={close}>
              Back
            </Btn>
            <Btn
              variant="primary"
              onClick={submit}
              disabled={blocked || !complete || busy || (askReason && reason.trim().length < 3)}
            >
              {busy ? "Closing…" : "Close shift"}
            </Btn>
          </>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AmountField({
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
        className="h-11 rounded-md border border-border bg-card px-3 text-[15px] text-foreground"
      />
    </label>
  );
}
