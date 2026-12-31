import { useCallback, useEffect, useState } from "react";
import { useAppContext } from "@/lib/app-context";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getSerametAccessToken } from "@/lib/access-token";
import {
  byCategory,
  MIXED_STATIONS,
  NO_STATION,
  type CategoryStationRow,
} from "@/printing/category-stations";
import { permissions } from "@/platform/permissions";

/** Decides which station's ticket each menu category prints on. One dish can differ in Menu. */
export function CategoryStations({ selectedBranchId }: { selectedBranchId: string }) {
  const { activeTenantId, branchId, platformState, hasPermission } = useAppContext();
  const mayManage = hasPermission(permissions.settingsHardwareManage);
  const [rows, setRows] = useState<CategoryStationRow[] | null>(null);
  const [failed, setFailed] = useState("");
  const [saving, setSaving] = useState("");
  const [notice, setNotice] = useState("");
  const stations = platformState.stations.filter(
    (station) =>
      station.tenantId === activeTenantId &&
      station.branchId === selectedBranchId &&
      station.active &&
      station.stationType !== "DISPATCH",
  );
  const send = useCallback(
    async (body?: Record<string, unknown>) => {
      const token = getSerametAccessToken();
      const response = await authenticatedFetch(
        `/api/seramet/printing/category-stations${body ? "" : `?branchId=${encodeURIComponent(selectedBranchId)}`}`,
        {
          method: body ? "PUT" : "GET",
          headers: {
            "Content-Type": "application/json",
            "x-seramet-branch-id": branchId,
            "x-seramet-tenant-id": activeTenantId,
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          ...(body ? { body: JSON.stringify({ branchId: selectedBranchId, ...body }) } : {}),
          signal: AbortSignal.timeout(15_000),
        },
      );
      const answer = (await response.json().catch(() => ({}))) as {
        categories?: CategoryStationRow[];
        message?: string;
      };
      if (!response.ok || !answer.categories)
        throw new Error(answer.message || "Couldn't reach the server. Try again.");
      setRows(answer.categories);
    },
    [activeTenantId, branchId, selectedBranchId],
  );
  useEffect(() => {
    if (!mayManage) return;
    send().catch((error: Error) => setFailed(error.message));
  }, [mayManage, send]);

  if (!mayManage) return null;
  const nameOf = (stationId: string | null) =>
    stations.find((station) => station.id === stationId)?.name ?? "No ticket";

  const choose = async (category: string, value: string) => {
    if (saving) return;
    setSaving(category);
    setNotice("");
    setFailed("");
    try {
      await send({ category, stationId: value === NO_STATION ? null : value });
      setNotice(`${category} saved.`);
    } catch (error) {
      setFailed(error instanceof Error ? error.message : "Couldn't save. Try again.");
    } finally {
      setSaving("");
    }
  };

  return (
    <section aria-labelledby="category-stations" className="grid max-w-xl gap-2">
      <h2 id="category-stations" className="text-[14px] font-semibold">
        Where each category is made
      </h2>
      <p className="text-[12px] text-muted-foreground">
        Its items print at that station. To change one item only, open it in Menu.
      </p>
      {failed && (
        <p role="alert" className="text-[13px] text-danger">
          {failed}
        </p>
      )}
      {notice && (
        <p role="status" className="text-[12px] text-muted-foreground">
          {notice}
        </p>
      )}
      {!rows ? (
        !failed && <p className="text-[13px] text-muted-foreground">Loading…</p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {byCategory(rows).map(({ category, items, chosen, places }) => (
            <li
              key={category}
              className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
            >
              <span className="min-w-0 flex-1 basis-40 text-[13px] font-medium [overflow-wrap:anywhere]">
                {category}
                <span className="block text-[12px] font-normal text-muted-foreground">
                  {chosen === MIXED_STATIONS
                    ? places.map((place) => `${nameOf(place.stationId)} ${place.items}`).join(", ")
                    : `${items} ${items === 1 ? "item" : "items"}`}
                </span>
              </span>
              <select
                aria-label={`Where ${category} is made`}
                value={chosen}
                disabled={Boolean(saving)}
                onChange={(event) => void choose(category, event.target.value)}
                className="h-10 min-w-40 rounded-md border border-border bg-background px-2 text-[14px]"
              >
                {chosen === MIXED_STATIONS && (
                  <option value={MIXED_STATIONS} disabled>
                    More than one place
                  </option>
                )}
                {stations.map((station) => (
                  <option key={station.id} value={station.id}>
                    {station.name}
                  </option>
                ))}
                <option value={NO_STATION}>No ticket (counter)</option>
              </select>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
