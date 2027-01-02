import { useCallback, useEffect, useRef, useState } from "react";

export type CountSummary = {
  id: string;
  branch_id: string;
  warehouse_id: string;
  warehouse_name: string;
  business_date: string;
  status: string;
  blind_count: number;
  created_at: string;
  item_count: number;
  counted_count: number;
  variance_count: number | null;
  variance_value_minor: number | null;
};

export type CountLine = {
  id: string;
  inventory_item_id: string;
  sku: string | null;
  name: string;
  unit_symbol: string | null;
  expected_quantity_minor: number | null;
  counted_quantity_minor: number;
  variance_quantity_minor: number | null;
  variance_value_minor: number | null;
  reason: string | null;
  counted: number;
};

export type CountDetail = {
  session: {
    id: string;
    branch_id: string;
    warehouse_name: string;
    business_date: string;
    status: string;
    blind_count: number;
    approval_reason: string | null;
    cancellation_reason: string | null;
  };
  lines: CountLine[];
};

const root = "/api/seramet/inventory/stock-counts";

async function read<T>(path: string, init: RequestInit, failed: string): Promise<T> {
  const response = await fetch(path, init);
  const body = (await response.json().catch(() => ({}))) as T & {
    message?: string;
    error?: string;
  };
  if (!response.ok) throw new Error(body.message ?? body.error ?? failed);
  return body;
}

export function useStockCounts(
  enabled: boolean,
  branchKey: string,
  headers: Record<string, string>,
) {
  const [counts, setCounts] = useState<CountSummary[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const turn = ++latest.current;
    if (!enabled || !branchKey) return;
    try {
      const rows = await Promise.all(
        branchKey
          .split("|")
          .map((branchId) =>
            read<{ counts: CountSummary[] }>(
              `${root}?branchId=${encodeURIComponent(branchId)}&limit=100`,
              { headers },
              "Stock counts didn't load. Try again.",
            ),
          ),
      );
      if (latest.current !== turn) return;
      setCounts(
        rows.flatMap((row) => row.counts).sort((a, b) => b.created_at.localeCompare(a.created_at)),
      );
      setStatus("ready");
    } catch {
      // What was read before stays; only a first read that fails has nothing to show.
      if (latest.current === turn) setStatus((value) => (value === "ready" ? value : "error"));
    }
  }, [branchKey, enabled, headers]);
  useEffect(() => {
    setCounts([]);
    setStatus("loading");
    void refresh();
  }, [refresh]);

  const detail = useCallback(
    async (id: string) =>
      (
        await read<{ detail: CountDetail }>(
          `${root}/${encodeURIComponent(id)}`,
          { headers },
          "This count didn't load. Try again.",
        )
      ).detail,
    [headers],
  );
  const send = useCallback(
    async (path: string, body: object) => {
      const answer = await read<{ count?: { id?: string } }>(
        `${root}/${path}`,
        { method: "POST", headers, body: JSON.stringify(body) },
        "That didn't work. Try again.",
      );
      await refresh();
      return answer;
    },
    [headers, refresh],
  );
  return { counts, status, refresh, detail, send };
}
