import { useRef, useState } from "react";
import { useAppContext } from "@/lib/app-context";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getSerametAccessToken } from "@/lib/access-token";
import { permissions } from "@/platform/permissions";
import { Btn } from "@/components/app/ui";
import {
  normalizeReceiptPayment,
  readReceiptPayment,
  receiptPaymentLabels,
  receiptPaymentLines,
  receiptPaymentMethods,
  type ReceiptPaymentMethod,
} from "@/printing/receipt-payment";

const inputClass = "h-9 max-w-full rounded-md border border-border bg-card px-2 text-[12px]";

/**
 * How customers pay the selected branch by M-Pesa: a Buy Goods till, a paybill and account, or
 * Pochi la Biashara. Printed under the address and phone on receipts, bills and invoices.
 */
export function ReceiptPaymentDetails({ selectedBranchId }: { selectedBranchId: string }) {
  const {
    activeTenantId,
    branchId,
    isAllBranches,
    switchableBranchRecords,
    platformState,
    hasPermission,
    refreshConfiguration,
  } = useAppContext();
  const selectedBranch = platformState.branches.find(
    (item) => item.tenantId === activeTenantId && item.id === selectedBranchId && item.active,
  );
  const current = readReceiptPayment(selectedBranch?.metadata);
  const [method, setMethod] = useState<ReceiptPaymentMethod | "NONE">(current?.method ?? "NONE");
  const [number, setNumber] = useState(current?.number ?? "");
  const [accountNumber, setAccountNumber] = useState(current?.accountNumber ?? "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const lock = useRef(false);
  const authorizedBranch = Boolean(
    selectedBranch &&
    ((!isAllBranches && selectedBranchId === branchId) ||
      switchableBranchRecords.some((item) => item.id === selectedBranchId)),
  );
  const mayManage =
    authorizedBranch &&
    (hasPermission(permissions.settingsHardwareManage) || hasPermission(permissions.setupManage));
  const draft =
    method === "NONE" ? undefined : normalizeReceiptPayment({ method, number, accountNumber });
  const preview = draft?.ok ? receiptPaymentLines(draft.details) : [];

  const save = async () => {
    if (!mayManage || lock.current) return;
    if (draft && !draft.ok) {
      setNotice(draft.message);
      return;
    }
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      const token = getSerametAccessToken();
      const response = await authenticatedFetch("/api/seramet/printing/receipt-payment", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "x-seramet-branch-id": branchId,
          "x-seramet-tenant-id": activeTenantId,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          branchId: selectedBranchId,
          method,
          ...(method === "NONE" ? {} : { number }),
          ...(method === "PAYBILL" ? { accountNumber } : {}),
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message || "Couldn't save. Try again.");
      }
      await refreshConfiguration();
      window.dispatchEvent(
        new CustomEvent("seramet:hardware-profile-change", {
          detail: { branchId: selectedBranchId },
        }),
      );
      setNotice(method === "NONE" ? "Removed from receipts." : "Saved. Receipts now show it.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Couldn't save. Try again.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-[12px] font-semibold">
          Customers pay by
          <select
            aria-label="Customers pay by"
            className={inputClass}
            value={method}
            disabled={!mayManage || busy}
            onChange={(event) => {
              setMethod(event.target.value as ReceiptPaymentMethod | "NONE");
              setNotice("");
            }}
          >
            <option value="NONE">Don't show on receipts</option>
            {receiptPaymentMethods.map((value) => (
              <option key={value} value={value}>
                {receiptPaymentLabels[value]}
              </option>
            ))}
          </select>
        </label>
        {method !== "NONE" && (
          <label className="grid gap-1 text-[12px] font-semibold">
            {method === "POCHI"
              ? "Phone number"
              : method === "PAYBILL"
                ? "Paybill number"
                : "Till number"}
            <input
              aria-label={
                method === "POCHI"
                  ? "Phone number"
                  : method === "PAYBILL"
                    ? "Paybill number"
                    : "Till number"
              }
              inputMode={method === "POCHI" ? "tel" : "numeric"}
              className={inputClass}
              value={number}
              disabled={!mayManage || busy}
              placeholder={method === "POCHI" ? "0712 345 678" : "4235484"}
              onChange={(event) => {
                setNumber(event.target.value);
                setNotice("");
              }}
            />
          </label>
        )}
        {method === "PAYBILL" && (
          <label className="grid gap-1 text-[12px] font-semibold">
            Account number
            <input
              aria-label="Account number"
              className={inputClass}
              value={accountNumber}
              disabled={!mayManage || busy}
              placeholder="RESTAURANT"
              onChange={(event) => {
                setAccountNumber(event.target.value);
                setNotice("");
              }}
            />
          </label>
        )}
        <Btn variant="primary" disabled={!mayManage || busy} onClick={() => void save()}>
          {busy ? "Saving..." : "Save"}
        </Btn>
        {notice && (
          <span role="status" className="text-[12px] text-muted-foreground">
            {notice}
          </span>
        )}
      </div>
      {preview.length > 0 && (
        <div className="text-[12px] text-muted-foreground">
          Prints under your address and phone:{" "}
          <span className="font-semibold text-foreground">{preview.join(" · ")}</span>
        </div>
      )}
      {!authorizedBranch && (
        <span className="text-[12px] text-muted-foreground">Select a branch first.</span>
      )}
    </div>
  );
}
