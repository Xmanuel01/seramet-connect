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

  const save = async () => {
    if (!mayManage || !selected || (selected === current && !changeBar) || lock.current) return;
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
    <div className="flex flex-wrap items-end gap-2">
      <label className="grid gap-1 text-[12px] font-semibold">
        Kitchen orders go to
        <select
          aria-label="Kitchen orders go to"
          className="h-9 max-w-full rounded-md border border-border bg-card px-2 text-[12px]"
          value={selected}
          disabled={!mayManage || busy}
          onChange={(event) => {
            setDraft(event.target.value as KitchenOperatingMode);
            setNotice("");
          }}
        >
          {!current && <option value="">Choose…</option>}
          {modes.map((mode) => (
            <option key={mode} value={mode}>
              {kitchenModeLabels[mode]}
            </option>
          ))}
        </select>
      </label>
      {(hasBar || currentBar) && (
        <label className="flex h-9 items-center gap-2 text-[12px] font-semibold">
          <input
            type="checkbox"
            checked={barScreen}
            disabled={!mayManage || busy}
            onChange={(event) => {
              setBarDraft(event.target.checked);
              setNotice("");
            }}
          />
          Enable Bar screen
        </label>
      )}
      <Btn
        variant="primary"
        disabled={!mayManage || busy || !selected || (selected === current && !changeBar)}
        onClick={() => void save()}
      >
        {busy ? "Saving..." : "Save configuration"}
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
  );
}
