import { useCallback, useEffect, useRef, useState } from "react";

export type StoreStockRow = {
  branchId: string;
  warehouse_id: string;
  warehouse_name: string;
  item_id: string;
  code: string;
  sku: string | null;
  name: string;
  category_id: string | null;
  category_name: string | null;
  unit_symbol: string | null;
  quantity_minor: number;
  quantity_reserved_minor: number;
  quantity_available_minor: number;
  average_unit_cost_minor: number;
  total_value_minor: number;
  reorder_point_minor: number;
  target_quantity_minor: number;
};

/** What each store holds of each item, for the branches being looked at. */
export function useStockByStore(
  enabled: boolean,
  branchKey: string,
  headers: Record<string, string>,
) {
  const [rows, setRows] = useState<StoreStockRow[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const turn = ++latest.current;
    if (!enabled || !branchKey) return;
    try {
      const next = await Promise.all(
        branchKey.split("|").map(async (branchId) => {
          const response = await fetch(
            `/api/seramet/inventory/stock-detail?branchId=${encodeURIComponent(branchId)}`,
            { headers },
          );
          if (!response.ok) throw new Error(`Stock detail ${response.status}`);
          const body = (await response.json()) as {
            detail: { rows: Omit<StoreStockRow, "branchId">[] };
          };
          return body.detail.rows.map((row) => ({ ...row, branchId }));
        }),
      );
      if (latest.current !== turn) return;
      setRows(next.flat());
      setStatus("ready");
    } catch {
      // What was read before stays; only a first read that fails has nothing to show.
      if (latest.current === turn) setStatus((value) => (value === "ready" ? value : "error"));
    }
  }, [branchKey, enabled, headers]);
  useEffect(() => {
    setRows([]);
    setStatus("loading");
    void refresh();
  }, [refresh]);
  return { rows, status, refresh };
}
