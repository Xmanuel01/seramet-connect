import { ResponsiveTable } from "@/components/app/ResponsiveTable";
import { useRef, useState } from "react";
import { Btn, Panel, PanelHead, Status, TD, TH } from "@/components/app/ui";
import {
  custodyObligationForOrder,
  riderHeldAmount,
  riderOutstandingForOrder,
  riderRemittedForOrder,
} from "@/delivery/delivery-model";
import type { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import type { TransactionOrder } from "@/lib/transaction-engine";
import { formatMoney } from "@/lib/currency";
import { formatMinor, parseMajorAmount } from "@/payments/money";
import { permissions } from "@/platform/permissions";

type Engine = ReturnType<typeof useTransactionEngine>;

export function DeliveryCashDue({
  engine,
  orders,
}: {
  engine: Engine;
  orders: TransactionOrder[];
}) {
  const { activeTenantId, branchId, isAllBranches, hasPermission, timeZone } = useAppContext();
  const { state, mutate, backendStatus } = engine;
  const [selected, setSelected] = useState("");
  const [amount, setAmount] = useState("");
  const [destinationId, setDestinationId] = useState("");
  const [reference, setReference] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const rows = orders.flatMap((order) => {
    const obligation = custodyObligationForOrder(state, order);
    if (!obligation || obligation.tenantId !== activeTenantId) return [];
    const collected = riderHeldAmount(state, order);
    if (collected <= 0) return [];
    return [
      {
        order,
        obligation,
        collected,
        remitted: riderRemittedForOrder(state, order),
        due: riderOutstandingForOrder(state, order),
      },
    ];
  });
  const groups = new Map<
    string,
    {
      name: string;
      branch: string;
      currency: string;
      collected: number;
      remitted: number;
      due: number;
    }
  >();
  for (const row of rows) {
    const o = row.obligation;
    const name = o.riderName || "Rider not identified";
    const key = JSON.stringify([o.branchId, o.currency, o.riderId || name]);
    const group = groups.get(key) ?? {
      name,
      branch: row.order.branch,
      currency: o.currency,
      collected: 0,
      remitted: 0,
      due: 0,
    };
    group.collected += row.collected;
    group.remitted += row.remitted;
    group.due += row.due;
    groups.set(key, group);
  }
  const obligationIds = new Set(rows.map((row) => row.obligation.id));
  const handovers = (state.paymentOperations?.custodyMovements ?? []).filter(
    (movement) =>
      movement.tenantId === activeTenantId &&
      obligationIds.has(movement.obligationId) &&
      movement.fromHolder === "RIDER" &&
      ["CASH_DRAWER", "MOBILE_MONEY_TILL", "BANK", "OTHER"].includes(movement.toHolder),
  );
  const current = rows.find((row) => row.obligation.id === selected);
  const canReconcile = hasPermission(permissions.paymentsReconcile) && !isAllBranches;
  const accounts = (state.paymentOperations?.accounts ?? []).filter(
    (account) =>
      account.active &&
      account.tenantId === activeTenantId &&
      (!account.branchId || account.branchId === branchId) &&
      account.currency === current?.obligation.currency &&
      ["CASH", "MOBILE_MONEY", "BANK"].includes(account.type),
  );
  const account = accounts.find((item) => item.id === destinationId);
  const eligible = (row: (typeof rows)[number]) =>
    canReconcile &&
    row.obligation.branchId === branchId &&
    Boolean(row.obligation.riderId || row.obligation.riderName) &&
    Boolean(row.obligation.custodyAccountId) &&
    !["CANCELLED", "DISPUTED", "REMITTED"].includes(row.obligation.status) &&
    row.due > 0;
  const open = (row: (typeof rows)[number]) => {
    setSelected(row.obligation.id);
    setAmount(String(row.due));
    setDestinationId("");
    setReference("");
    setNotice("");
  };
  async function recordHandover() {
    if (!current || !eligible(current) || !account || lock.current || backendStatus !== "synced")
      return;
    if (account.type !== "CASH" && !reference.trim()) {
      setNotice("Enter the transaction reference.");
      return;
    }
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      const amountMinor = parseMajorAmount(amount, current.obligation.currency);
      if (
        amountMinor <= 0 ||
        amountMinor > parseMajorAmount(current.due, current.obligation.currency)
      ) {
        throw new Error("Enter an amount within the outstanding rider balance.");
      }
      const result = await mutate("recordRiderRemittance", {
        input: {
          obligationId: current.obligation.id,
          amountMinor,
          tender:
            account.type === "CASH" ? "CASH" : account.type === "BANK" ? "BANK" : "MOBILE_MONEY",
          toHolder:
            account.type === "CASH"
              ? "CASH_DRAWER"
              : account.type === "BANK"
                ? "BANK"
                : "MOBILE_MONEY_TILL",
          destinationAccountId: account.id,
          ...(reference.trim() ? { reference: reference.trim() } : {}),
        },
      });
      const confirmed = result?.state?.paymentOperations?.custodyObligations.find(
        (item) => item.id === current.obligation.id,
      );
      if (
        !confirmed ||
        confirmed.remittedMinor < current.obligation.remittedMinor + amountMinor ||
        (result && "offline" in result && result.offline)
      ) {
        throw new Error("Handover not confirmed. Verify the recorded movement before retrying.");
      }
      setNotice("Rider handover recorded.");
      setSelected("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Handover could not be recorded.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {notice && (
        <p role="status" className="rounded-md border border-border bg-card p-3 text-sm">
          {notice}
        </p>
      )}
      <Panel>
        <PanelHead title="Rider cash due" />
        <div className="overflow-x-auto">
          <ResponsiveTable className="w-full text-left">
            <thead>
              <tr>
                <TH>Rider</TH>
                <TH>Branch</TH>
                <TH>Collected</TH>
                <TH>Submitted</TH>
                <TH>Balance due</TH>
              </tr>
            </thead>
            <tbody>
              {[...groups.entries()].map(([key, row]) => (
                <tr key={key}>
                  <TD className="font-semibold">{row.name}</TD>
                  <TD>{row.branch}</TD>
                  <TD>{formatMoney(row.collected, row.currency)}</TD>
                  <TD>{formatMoney(row.remitted, row.currency)}</TD>
                  <TD className="font-semibold">{formatMoney(row.due, row.currency)}</TD>
                </tr>
              ))}
              {!groups.size && (
                <tr>
                  <TD colSpan={5}>No rider collections recorded.</TD>
                </tr>
              )}
            </tbody>
          </ResponsiveTable>
        </div>
      </Panel>
      <Panel>
        <PanelHead title="Outstanding collections" sub="Select an order to record its handover." />
        {isAllBranches && (
          <p className="p-4 text-sm text-muted-foreground">
            Select one branch to record a handover.
          </p>
        )}
        <div className="divide-y divide-border">
          {rows
            .filter((row) => row.due > 0)
            .map((row) => (
              <div
                key={row.obligation.id}
                className="flex flex-wrap items-center justify-between gap-3 p-4"
              >
                <div>
                  <div className="font-semibold">
                    {row.order.id} · {row.obligation.riderName || "Rider not identified"}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {row.order.customer} · {row.order.branch}
                  </p>
                </div>
                <Status>{formatMoney(row.due, row.obligation.currency)} due</Status>
                {eligible(row) ? (
                  <Btn disabled={busy} onClick={() => open(row)}>
                    Record handover
                  </Btn>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    Review with an authorised manager
                  </span>
                )}
              </div>
            ))}
          {!rows.some((row) => row.due > 0) && (
            <p className="p-4 text-sm text-muted-foreground">No outstanding rider collections.</p>
          )}
        </div>
        {current && eligible(current) && (
          <div className="space-y-3 border-t border-border p-4">
            <div className="font-semibold">
              {current.order.id} · {current.obligation.riderName}
            </div>
            <label className="grid gap-1 text-sm">
              Amount received ({current.obligation.currency})
              <input
                inputMode="decimal"
                value={amount}
                disabled={busy}
                onChange={(event) => setAmount(event.target.value)}
                className="h-10 rounded-md border border-border bg-card px-3"
              />
            </label>
            <label className="grid gap-1 text-sm">
              Received into
              <select
                value={destinationId}
                disabled={busy}
                onChange={(event) => setDestinationId(event.target.value)}
                className="h-10 rounded-md border border-border bg-card px-3"
              >
                <option value="">Select receiving account</option>
                {accounts.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            {!accounts.length && (
              <p className="text-sm text-muted-foreground">
                No matching receiving account is configured for this branch and currency.
              </p>
            )}
            <label className="grid gap-1 text-sm">
              Transaction reference {account?.type === "CASH" ? "(optional)" : ""}
              <input
                value={reference}
                disabled={busy}
                onChange={(event) => setReference(event.target.value)}
                className="h-10 rounded-md border border-border bg-card px-3"
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <Btn disabled={busy} onClick={() => setSelected("")}>
                Cancel
              </Btn>
              <Btn
                variant="primary"
                disabled={busy || !account || backendStatus !== "synced"}
                onClick={() => void recordHandover()}
              >
                {busy ? "Recording..." : "Confirm handover"}
              </Btn>
            </div>
          </div>
        )}
      </Panel>
      <Panel>
        <PanelHead
          title="Handover history"
          sub={`Showing ${Math.min(handovers.length, 50)} of ${handovers.length} loaded handovers`}
        />
        <div className="overflow-x-auto">
          <ResponsiveTable className="w-full text-left">
            <thead>
              <tr>
                <TH>Order</TH>
                <TH>Rider</TH>
                <TH>Amount</TH>
                <TH>Received</TH>
                <TH>Reference</TH>
              </tr>
            </thead>
            <tbody>
              {[...handovers]
                .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
                .slice(0, 50)
                .map((movement) => (
                  <tr key={movement.id}>
                    <TD>{movement.orderId}</TD>
                    <TD>{movement.riderName ?? "Rider not identified"}</TD>
                    <TD>{formatMinor(movement.amountMinor, movement.currency)}</TD>
                    <TD>{new Date(movement.occurredAt).toLocaleString(undefined, { timeZone })}</TD>
                    <TD>{movement.reference ?? "—"}</TD>
                  </tr>
                ))}
              {!handovers.length && (
                <tr>
                  <TD colSpan={5}>No handovers recorded.</TD>
                </tr>
              )}
            </tbody>
          </ResponsiveTable>
        </div>
      </Panel>
    </div>
  );
}
