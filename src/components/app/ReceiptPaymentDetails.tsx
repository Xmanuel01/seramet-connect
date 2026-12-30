import { PrintTemplateDesigner } from "./PrintTemplateDesigner";
import { templateSchema, type Templates } from "@/printing/template-rows";
import { useRef, useState } from "react";
import { useAppContext } from "@/lib/app-context";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getSerametAccessToken } from "@/lib/access-token";
import { permissions } from "@/platform/permissions";
import { Btn } from "@/components/app/ui";
import {
  normalizeReceiptPayment,
  readReceiptPayment,
  readReceiptContact,
  defaultTypography,
  type PrintTypography,
  receiptPaymentLabels,
  receiptPaymentLines,
  receiptPaymentMethods,
  type ReceiptPaymentMethod,
} from "@/printing/receipt-payment";

const inputClass = "h-9 max-w-full rounded-md border border-border bg-card px-2 text-[12px]";

/**
 * How customers pay the selected branch by M-Pesa: a Buy Goods till, a paybill and account, or
 * Pochi la Biashara. Printed below the grand total on receipts, bills and invoices.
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
  const contact = readReceiptContact(selectedBranch?.metadata);
  const [typography, setTypography] = useState<PrintTypography>(
    contact.typography ?? defaultTypography,
  );
  const [templates, setTemplates] = useState<Templates>(contact.templates ?? {});
  const [location, setLocation] = useState(contact.location);
  const [phone, setPhone] = useState(contact.phone);
  const [socials, setSocials] = useState(contact.socials.join("\n"));
  const handles = socials
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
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
    if (handles.length > 3 || handles.some((line) => line.length > 64)) {
      setNotice(
        "Enter up to three social accounts, each on its own line with up to 64 characters.",
      );
      return;
    }
    if (!templateSchema.safeParse(templates).success) {
      setNotice("Check the template rows for unsupported characters or fields.");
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
          contact: {
            templates,
            typography,
            location: location.trim(),
            phone: phone.trim(),
            socials: handles,
          },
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
      setNotice("Receipt and invoice details saved.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Couldn't save. Try again.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="grid min-w-0 grid-cols-1 gap-3">
      <fieldset disabled={!mayManage || busy} className="grid min-w-0 grid-cols-2 gap-3">
        <legend className="mb-2 text-[14px] font-semibold">Receipts, invoices and tickets</legend>
        <label className="grid min-w-0 gap-1 text-xs font-semibold">
          Font
          <select
            className={inputClass}
            value={typography.family}
            onChange={(e) => {
              setTypography({ ...typography, family: e.target.value as PrintTypography["family"] });
              setNotice("");
            }}
          >
            <option value="Roboto">Roboto</option>
            <option value="Classic">Classic</option>
          </select>
        </label>
        <label className="grid min-w-0 gap-1 text-xs font-semibold">
          Font size
          <select
            className={inputClass}
            value={typography.size}
            onChange={(e) => {
              setTypography({ ...typography, size: e.target.value as PrintTypography["size"] });
              setNotice("");
            }}
          >
            <option value="small">Small</option>
            <option value="normal">Standard</option>
            <option value="large">Large</option>
          </select>
        </label>
      </fieldset>
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="grid min-w-0 gap-1 text-xs font-semibold">
          Location
          <input
            className={inputClass}
            value={location}
            disabled={!mayManage || busy}
            maxLength={120}
            placeholder="Blank uses your business address"
            onChange={(e) => {
              setLocation(e.target.value);
              setNotice("");
            }}
          />
        </label>
        <label className="grid min-w-0 gap-1 text-xs font-semibold">
          Contact phone
          <input
            type="tel"
            className={inputClass}
            value={phone}
            disabled={!mayManage || busy}
            maxLength={40}
            placeholder="Blank uses your business phone"
            onChange={(e) => {
              setPhone(e.target.value);
              setNotice("");
            }}
          />
        </label>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid min-w-0 max-w-full gap-1 text-[12px] font-semibold">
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
          <label className="grid min-w-0 max-w-full gap-1 text-[12px] font-semibold">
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
          <label className="grid min-w-0 max-w-full gap-1 text-[12px] font-semibold">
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
      </div>
      <details className="rounded-lg border border-border">
        <summary className="cursor-pointer px-3 py-3 text-[13px] font-semibold">
          More: spacing, social accounts and templates
        </summary>
        <div className="grid min-w-0 grid-cols-1 gap-3 border-t border-border p-3">
          <fieldset disabled={!mayManage || busy} className="min-w-0">
            <label className="grid min-w-0 gap-1 text-xs font-semibold">
              Line spacing
              <select
                className={inputClass}
                value={typography.spacing}
                onChange={(e) => {
                  setTypography({
                    ...typography,
                    spacing: Number(e.target.value) as PrintTypography["spacing"],
                  });
                  setNotice("");
                }}
              >
                <option value="1">Single</option>
                <option value="1.5">1.5 lines</option>
                <option value="2">Double</option>
              </select>
            </label>
          </fieldset>
          <label className="grid min-w-0 gap-1 text-xs font-semibold sm:col-span-2">
            Social accounts (up to 3, one per line)
            <textarea
              rows={3}
              className="rounded-md border border-border bg-card p-2 text-xs"
              value={socials}
              disabled={!mayManage || busy}
              placeholder="Instagram @yourrestaurant"
              onChange={(e) => {
                setSocials(e.target.value);
                setNotice("");
              }}
            />
          </label>
          <PrintTemplateDesigner
            disabled={!mayManage || busy}
            branch={selectedBranch?.name ?? ""}
            typography={typography}
            templates={templates}
            onChange={(next) => {
              setTemplates(next);
              setNotice("");
            }}
          />
          <p className="text-xs text-muted-foreground">
            Fonts and sizes show only on printers set to image mode. Larger text uses more paper.
          </p>
        </div>
      </details>
      <div className="flex flex-wrap items-center gap-3">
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
          Prints on the left below the grand total:{" "}
          <span className="font-semibold text-foreground">{preview.join(" · ")}</span>
        </div>
      )}
      {!authorizedBranch && (
        <span className="text-[12px] text-muted-foreground">Select a branch first.</span>
      )}
    </div>
  );
}
