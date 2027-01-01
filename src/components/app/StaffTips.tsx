import { useState } from "react";
import { SideSheet } from "@/components/app/page-parts";
import { RecordFacts, RecordList } from "@/components/app/RecordList";
import { Btn } from "@/components/app/ui";
import { useAppContext } from "@/lib/app-context";
import { formatDate, formatDateTime } from "@/lib/currency";
import type { TransactionState } from "@/lib/transaction-engine";
import { reportError } from "@/lib/user-facing-error";
import { formatMinor, majorFromMinor, parseMajorAmount, sumMinor } from "@/payments/money";
import { equalSplit, tipPayoutMethods, tipsOwedMinor, tipStaff } from "@/payments/tip-payouts";
import type { TipPayout } from "@/payments/types";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

const field =
  "h-10 w-full rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none";
const labelStyle = "grid gap-1 text-[12px] font-semibold text-muted-foreground";

/** Overpayments, Staff tips: what staff are owed, paying it, and every pay-out. */
export function StaffTips({
  state,
  mutate,
  search,
}: {
  state: TransactionState;
  mutate: (action: string, payload: unknown) => Promise<unknown>;
  search: (values: Array<string | undefined>) => boolean;
}) {
  const { activeTenantId, branchId, isAllBranches, branchRecords, hasPermission } = useAppContext();
  const [openId, setOpenId] = useState("");
  const [paying, setPaying] = useState(false);
  const [notice, setNotice] = useState("");
  const repository = getConfigurationRepository();
  const currency = repository.getTenant(activeTenantId).defaultCurrency;
  const methods = new Map(
    repository
      .listPaymentMethods(activeTenantId, false)
      .map((method) => [method.id, method.displayName]),
  );
  const money = (minor: number) => formatMinor(minor, currency);
  const all = (state.paymentOperations?.tipPayouts ?? []).filter(
    (row) => row.tenantId === activeTenantId && (isAllBranches || row.branchId === branchId),
  );
  const rows = all.filter((row) =>
    search([row.reference, row.paidBy, ...row.lines.map((line) => line.employeeName)]),
  );
  const owed = isAllBranches
    ? 0
    : tipsOwedMinor(state, { tenantId: activeTenantId, branchId, currency });
  const nameOf = (row: TipPayout) =>
    row.lines.length > 2
      ? `${row.lines[0]!.employeeName} and ${row.lines.length - 1} others`
      : row.lines.map((line) => line.employeeName).join(" and ");
  const howOf = (row: TipPayout) =>
    row.type === "CASH" ? "Cash" : (methods.get(row.paymentMethodId ?? "") ?? "Sent");

  return (
    <div className="grid gap-3">
      {isAllBranches ? (
        <p className="text-[13px] text-muted-foreground">Choose a branch to pay its tips.</p>
      ) : (
        owed > 0 &&
        (hasPermission(permissions.cashPayoutApprove) ? (
          <Btn
            variant="primary"
            className="w-full sm:w-auto sm:justify-self-start"
            onClick={() => {
              setNotice("");
              setPaying(true);
            }}
          >
            Pay tips to staff
          </Btn>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            Someone who can approve till pay-outs pays these.
          </p>
        ))
      )}
      {notice && (
        <p role="status" className="text-[13px] font-medium">
          {notice}
        </p>
      )}
      <RecordList
        label="Tip pay-outs"
        one="pay-out"
        nameLabel="Staff"
        rows={rows}
        name={nameOf}
        openId={openId}
        onOpen={(id) => {
          setOpenId(id);
          setNotice("");
        }}
        columns={[
          { label: "Paid by", cell: (row) => row.paidBy },
          {
            label: "How",
            cell: (row) => (row.undone ? `${howOf(row)}, undone` : howOf(row)),
          },
          { label: "Code", cell: (row) => row.reference ?? "—", className: "num" },
          {
            label: "Day",
            cell: (row) => formatDate(row.createdAt),
            className: "text-muted-foreground",
          },
          { label: "Amount", cell: (row) => money(row.amountMinor), right: true },
        ]}
        phone={(row) => ({
          title: nameOf(row),
          sub: [
            row.undone ? "Undone" : undefined,
            howOf(row),
            row.reference,
            formatDate(row.createdAt),
          ]
            .filter(Boolean)
            .join(" · "),
          amount: money(row.amountMinor),
          status: null,
        })}
        heading={(row) => ({
          title: `${money(row.amountMinor)} in tips`,
          description: formatDateTime(row.createdAt),
        })}
        details={(row) => (
          <div className="space-y-3 text-[13px]">
            <ul aria-label="Who got it" className="divide-y divide-border border-y">
              {row.lines.map((line) => (
                <li key={line.employeeId} className="flex justify-between gap-3 py-2">
                  <span>{line.employeeName}</span>
                  <span className="num font-semibold">{money(line.amountMinor)}</span>
                </li>
              ))}
            </ul>
            <RecordFacts
              facts={[
                ["How", howOf(row)],
                ["Code", row.reference],
                ["Paid by", row.paidBy],
                ["Drawer", row.drawerSessionId],
                [
                  "Undone",
                  row.undone
                    ? `${formatDateTime(row.undone.at)} by ${row.undone.by}: ${row.undone.reason}`
                    : undefined,
                ],
                [
                  "Branch",
                  isAllBranches
                    ? branchRecords.find((branch) => branch.id === row.branchId)?.name
                    : undefined,
                ],
              ]}
            />
          </div>
        )}
        actions={(row) =>
          !isAllBranches &&
          !row.undone &&
          hasPermission(permissions.cashPayoutApprove) && (
            <UndoPayout
              key={row.id}
              row={row}
              state={state}
              mutate={mutate}
              onDone={() => {
                setOpenId("");
                setNotice(`Undone. ${money(row.amountMinor)} is owed to staff again.`);
              }}
            />
          )
        }
        emptyText={all.length ? "Nothing found." : "No tips have been paid out yet."}
      />
      <SideSheet
        open={paying}
        onOpenChange={setPaying}
        title="Pay tips to staff"
        description={`${money(owed)} is owed to staff.`}
      >
        <PayTips
          key={`${branchId}:${owed}`}
          state={state}
          mutate={mutate}
          owedMinor={owed}
          currency={currency}
          onDone={(message) => {
            setPaying(false);
            setNotice(message);
          }}
        />
      </SideSheet>
    </div>
  );
}

/** Takes back a pay-out recorded by mistake. */
function UndoPayout({
  row,
  state,
  mutate,
  onDone,
}: {
  row: TipPayout;
  state: TransactionState;
  mutate: (action: string, payload: unknown) => Promise<unknown>;
  onDone: () => void;
}) {
  const { currentUser } = useAppContext();
  const drawers = openDrawers(state, row.tenantId, row.branchId);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [drawerId, setDrawerId] = useState(
    () =>
      (
        drawers.find((drawer) => drawer.id === row.drawerSessionId) ??
        drawers.find((drawer) => drawer.employeeId === currentUser.id) ??
        drawers[0]
      )?.id ?? "",
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const cash = row.type === "CASH";
  const money = formatMinor(row.amountMinor, row.currency);
  const missing = cash && !drawerId ? "Open a cash drawer first." : "";

  if (!open)
    return (
      <Btn className="w-full" onClick={() => setOpen(true)}>
        Undo this pay-out
      </Btn>
    );
  return (
    <form
      aria-label="Undo this pay-out"
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || missing || reason.trim().length < 3) return;
        setBusy(true);
        setProblem("");
        mutate("undoTipPayout", {
          tipPayoutId: row.id,
          reason,
          ...(cash ? { drawerSessionId: drawerId } : {}),
        }).then(onDone, (error) => {
          setProblem(reportError(error, "That didn't save. Try again."));
          setBusy(false);
        });
      }}
    >
      <p className="text-[13px]">
        {cash
          ? `Put ${money} back in the drawer first.`
          : `Only if the ${money} was never sent, or has come back.`}
      </p>
      {cash && drawers.length > 1 && (
        <label className={labelStyle}>
          Drawer
          <select
            value={drawerId}
            onChange={(event) => setDrawerId(event.target.value)}
            className={field}
          >
            {drawers.map((drawer) => (
              <option key={drawer.id} value={drawer.id}>
                {tipStaff(row.tenantId, row.branchId).find((user) => user.id === drawer.employeeId)
                  ?.name ?? drawer.id}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className={labelStyle}>
        Reason
        <input
          value={reason}
          maxLength={300}
          onChange={(event) => setReason(event.target.value)}
          className={field}
        />
      </label>
      {(problem || missing) && (
        <p role="alert" className="text-[13px] text-destructive">
          {problem || missing}
        </p>
      )}
      <div className="flex gap-2">
        <Btn type="button" className="flex-1" onClick={() => setOpen(false)}>
          Keep it
        </Btn>
        <Btn
          type="submit"
          variant="primary"
          className="flex-1"
          disabled={busy || Boolean(missing) || reason.trim().length < 3}
        >
          Undo {money}
        </Btn>
      </div>
    </form>
  );
}

const openDrawers = (state: TransactionState, tenantId: string, branchId: string) =>
  (state.paymentOperations?.drawerSessions ?? []).filter(
    (row) => row.tenantId === tenantId && row.branchId === branchId && row.status === "OPEN",
  );

function PayTips({
  state,
  mutate,
  owedMinor,
  currency,
  onDone,
}: {
  state: TransactionState;
  mutate: (action: string, payload: unknown) => Promise<unknown>;
  owedMinor: number;
  currency: string;
  onDone: (message: string) => void;
}) {
  const { activeTenantId, branchId, currentUser } = useAppContext();
  const staff = tipStaff(activeTenantId, branchId);
  const methods = tipPayoutMethods(activeTenantId);
  const drawers = openDrawers(state, activeTenantId, branchId);
  const [amount, setAmount] = useState(String(majorFromMinor(owedMinor, currency)));
  const [chosen, setChosen] = useState<string[]>([]);
  /** Amounts typed for one person; everyone else shares what is left equally. */
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [how, setHow] = useState("CASH");
  const [drawerId, setDrawerId] = useState(
    () => (drawers.find((row) => row.employeeId === currentUser.id) ?? drawers[0])?.id ?? "",
  );
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  const minorOf = (value: string) => {
    try {
      return parseMajorAmount(value, currency);
    } catch {
      return undefined;
    }
  };
  const totalMinor = minorOf(amount) ?? 0;
  const people = staff.filter((user) => chosen.includes(user.id));
  const sharing = people.filter((user) => typed[user.id] === undefined);
  const typedMinor = sumMinor(people.map((user) => minorOf(typed[user.id] ?? "0") ?? 0));
  const shares = equalSplit(
    Math.max(0, totalMinor - typedMinor),
    sharing.length,
    parseMajorAmount("1", currency),
  );
  const amountOf = (id: string) =>
    typed[id] !== undefined
      ? (minorOf(typed[id]) ?? 0)
      : (shares[sharing.findIndex((user) => user.id === id)] ?? 0);
  const lines = people.map((user) => ({ employeeId: user.id, amountMinor: amountOf(user.id) }));
  const splitMinor = sumMinor(lines.map((line) => line.amountMinor));
  const money = (minor: number) => formatMinor(minor, currency);
  const cash = how === "CASH";
  const missing = !people.length
    ? "Choose who gets the tips."
    : totalMinor <= 0 || lines.some((line) => line.amountMinor <= 0)
      ? "Enter an amount for each person."
      : totalMinor > owedMinor
        ? `Only ${money(owedMinor)} is owed.`
        : splitMinor !== totalMinor
          ? `The shares add up to ${money(splitMinor)}, not ${money(totalMinor)}.`
          : cash && !drawerId
            ? "Open a cash drawer first."
            : !cash && code.trim().length < 3
              ? "Enter the code of the payment you sent."
              : "";

  const pay = async () => {
    if (busy || missing) return;
    setBusy(true);
    setProblem("");
    try {
      await mutate("payOutTips", {
        lines,
        ...(cash
          ? { type: "CASH", drawerSessionId: drawerId }
          : { type: "SENT", paymentMethodId: how, reference: code }),
      });
      onDone(`${money(totalMinor)} paid.`);
    } catch (error) {
      setProblem(reportError(error, "That didn't save. Try again."));
      setBusy(false);
    }
  };

  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void pay();
      }}
    >
      <label className={labelStyle}>
        Amount to share
        <input
          inputMode="decimal"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
          className={field}
        />
      </label>
      <fieldset>
        <div className="flex items-center justify-between gap-2">
          <legend className="contents text-[12px] font-semibold text-muted-foreground">
            Who gets it
          </legend>
          <button
            type="button"
            className="min-h-10 text-[13px] font-semibold text-primary"
            onClick={() => {
              setChosen(chosen.length === staff.length ? [] : staff.map((user) => user.id));
              setTyped({});
            }}
          >
            {chosen.length === staff.length ? "Clear" : "Everyone"}
          </button>
        </div>
        <ul className="divide-y divide-border border-y">
          {staff.map((user) => {
            const on = chosen.includes(user.id);
            return (
              <li key={user.id} className="flex min-h-12 items-center gap-3">
                <label className="flex min-h-12 min-w-0 flex-1 items-center gap-3 text-[13px]">
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() => {
                      setChosen(on ? chosen.filter((id) => id !== user.id) : [...chosen, user.id]);
                      setTyped(({ [user.id]: _gone, ...rest }) => rest);
                    }}
                    className="h-5 w-5 shrink-0"
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{user.name}</span>
                </label>
                {on && (
                  <input
                    aria-label={`Amount for ${user.name}`}
                    inputMode="decimal"
                    value={typed[user.id] ?? String(majorFromMinor(amountOf(user.id), currency))}
                    onChange={(event) => setTyped({ ...typed, [user.id]: event.target.value })}
                    className="num h-10 w-28 shrink-0 rounded-md border border-border bg-card px-3 text-right text-[13px] outline-none"
                  />
                )}
              </li>
            );
          })}
        </ul>
      </fieldset>
      <label className={labelStyle}>
        Paid by
        <select value={how} onChange={(event) => setHow(event.target.value)} className={field}>
          <option value="CASH">Cash from the drawer</option>
          {methods.map((method) => (
            <option key={method.id} value={method.id}>
              {method.displayName}, already sent
            </option>
          ))}
        </select>
      </label>
      {cash && drawers.length > 1 && (
        <label className={labelStyle}>
          Drawer
          <select
            value={drawerId}
            onChange={(event) => setDrawerId(event.target.value)}
            className={field}
          >
            {drawers.map((row) => (
              <option key={row.id} value={row.id}>
                {staff.find((user) => user.id === row.employeeId)?.name ?? row.id}
              </option>
            ))}
          </select>
        </label>
      )}
      {!cash && (
        <label className={labelStyle}>
          Payment code
          <input
            value={code}
            maxLength={64}
            onChange={(event) => setCode(event.target.value)}
            className={field}
          />
        </label>
      )}
      <p role="status" className="min-h-5 text-[13px] text-muted-foreground">
        {problem || missing}
      </p>
      <Btn type="submit" variant="primary" disabled={busy || Boolean(missing)}>
        Pay {money(totalMinor)}
      </Btn>
    </form>
  );
}
