import { dispatchGetsWholeOrder, wholeOrderDispatchStation } from "@/printing/dispatch-ticket";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { useRef, useState } from "react";
import { useAppContext } from "@/lib/app-context";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getSerametAccessToken } from "@/lib/access-token";
import { permissions } from "@/platform/permissions";
import { kitchenModeLabels } from "@/lib/printer-labels";
import type { KitchenOperatingMode } from "@/lib/seramet-print-service";
import { Btn } from "@/components/app/ui";
import { barScreenEnabled, readConfiguredKitchenMode } from "@/kitchen/kds-availability";

const modes: KitchenOperatingMode[] = [
  "KDS_ONLY",
  "KDS_AND_PRINTER",
  "PRINTER_ONLY",
  "NO_DEDICATED_KITCHEN_SYSTEM",
];

/** Save the explicit selected branch, not the active session's fallback branch. */
export function KitchenModeChooser({ selectedBranchId }: { selectedBranchId: string }) {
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
  const current = readConfiguredKitchenMode(selectedBranch?.metadata["kitchenMode"]);
  const currentBar = barScreenEnabled(selectedBranch?.metadata);
  const [barDraft, setBarDraft] = useState<boolean>();
  const hasBar = platformState.stations.some(
    (station) =>
      station.tenantId === activeTenantId &&
      station.branchId === selectedBranchId &&
      station.active &&
      ["BAR", "COFFEE"].includes(station.stationType),
  );
  const barScreen = barDraft ?? currentBar;
  const changeBar = (hasBar || currentBar) && barScreen !== currentBar;
  const currentDispatch = dispatchGetsWholeOrder(selectedBranch?.metadata);
  const [dispatchDraft, setDispatchDraft] = useState<boolean>();
  const dispatchWholeOrder = dispatchDraft ?? currentDispatch;
  const changeDispatch = dispatchWholeOrder !== currentDispatch;
  const dispatchHasPrinter = selectedBranch
    ? wholeOrderDispatchStation(getConfigurationRepository(), activeTenantId, selectedBranchId) !==
      undefined
    : false;
  const [draft, setDraft] = useState<KitchenOperatingMode | "">("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const lock = useRef(false);
  const authorizedBranch = Boolean(
    selectedBranch &&
    ((!isAllBranches && selectedBranchId === branchId) ||
      switchableBranchRecords.some((item) => item.id === selectedBranchId)),
  );
  const mayManage = authorizedBranch && hasPermission(permissions.settingsHardwareManage);
  const selected = draft || current || "";
  const unchanged = selected === current && !changeBar && !changeDispatch;

  const save = async () => {
    if (!mayManage || !selected || unchanged || lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    let saved = false;
    try {
      const token = getSerametAccessToken();
      const response = await authenticatedFetch("/api/seramet/printing/kitchen-mode", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "x-seramet-branch-id": branchId,
          "x-seramet-tenant-id": activeTenantId,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          branchId: selectedBranchId,
          kitchenMode: selected,
          ...(changeBar ? { barScreen } : {}),
          ...(changeDispatch ? { dispatchWholeOrder } : {}),
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message || "Couldn't save. Try again.");
      }
      saved = true;
      await refreshConfiguration();
      window.dispatchEvent(
        new CustomEvent("seramet:hardware-profile-change", {
          detail: { branchId: selectedBranchId },
        }),
      );
      setDraft("");
      setBarDraft(undefined);
      setDispatchDraft(undefined);
      setNotice("Saved.");
    } catch (error) {
      setNotice(
        saved
          ? "Saved on the server. Refresh the page to load the confirmed configuration."
          : error instanceof Error
            ? error.message
            : "Couldn't save. Try again.",
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="grid max-w-xl gap-3">
      <fieldset disabled={!mayManage || busy} className="min-w-0">
        <legend className="mb-2 text-[14px] font-semibold">Kitchen orders go to</legend>
        <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
          {modes.map((mode) => (
            <label
              key={mode}
              className="flex min-h-12 cursor-pointer items-center gap-3 px-3 py-2 text-[13px] font-medium has-[:checked]:bg-accent"
            >
              <input
                type="radio"
                name={`kitchen-mode-${selectedBranchId}`}
                value={mode}
                checked={selected === mode}
                onChange={() => {
                  setDraft(mode);
                  setNotice("");
                }}
                className="h-4 w-4 shrink-0 accent-primary"
              />
              {kitchenModeLabels[mode]}
            </label>
          ))}
        </div>
      </fieldset>
      {(hasBar || currentBar) && (
        <label className="flex min-h-11 items-center gap-3 rounded-lg border border-border px-3 text-[13px] font-medium">
          <input
            type="checkbox"
            checked={barScreen}
            disabled={!mayManage || busy}
            onChange={(event) => {
              setBarDraft(event.target.checked);
              setNotice("");
            }}
            className="h-4 w-4 shrink-0 accent-primary"
          />
          The bar has its own screen
        </label>
      )}
      <label className="flex min-h-11 items-center gap-3 rounded-lg border border-border px-3 py-2 text-[13px] font-medium">
        <input
          type="checkbox"
          checked={dispatchWholeOrder}
          disabled={!mayManage || busy}
          onChange={(event) => {
            setDispatchDraft(event.target.checked);
            setNotice("");
          }}
          className="h-4 w-4 shrink-0 accent-primary"
        />
        <span>
          Dispatch prints the whole order
          <span className="block text-[12px] font-normal text-muted-foreground">
            Other printers get only the items made at their station.
          </span>
        </span>
      </label>
      {currentDispatch && !changeDispatch && !dispatchHasPrinter && (
        <p role="status" className="text-[13px] font-medium text-warning">
          No printer is set for Dispatch yet. Open the printer on the Printers tab and tick
          Dispatch.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Btn
          variant="primary"
          disabled={!mayManage || busy || !selected || unchanged}
          onClick={() => void save()}
        >
          {busy ? "Saving..." : "Save kitchen setup"}
        </Btn>
        {notice && (
          <span role="status" className="text-[12px] text-muted-foreground">
            {notice}
          </span>
        )}
        {!authorizedBranch && (
          <span className="text-[12px] text-muted-foreground">Select a branch first.</span>
        )}
      </div>
    </div>
  );
}
