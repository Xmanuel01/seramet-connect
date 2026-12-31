import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useAppContext } from "@/lib/app-context";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getSerametAccessToken } from "@/lib/access-token";
import { changesItemCounts } from "@/lib/realtime-relevance";
import {
  defaultItemCountSettings,
  type ItemCount,
  type ItemCountRights,
  type ItemCountSettings,
} from "@/item-counts/types";

export type ItemCountsView = {
  /** False until the first answer. Nothing is limited or warned about before it. */
  loaded: boolean;
  error: string;
  counts: ItemCount[];
  settings: ItemCountSettings;
  may: ItemCountRights;
};

const empty: ItemCountsView = {
  loaded: false,
  error: "",
  counts: [],
  settings: defaultItemCountSettings,
  may: { recordFood: false, recordGoods: false, manage: false },
};

const REFRESH_MS = 60_000;
/** Sales come in bursts; every screen asks at most this often. */
const LIVE_GAP_MS = 2_000;

type Scope = { tenantId: string; branchId: string; userId: string };

/** One copy per branch and person in this tab, however many parts of the page use it. */
class CountsStore {
  private view = empty;
  private readonly listeners = new Set<() => void>();
  private stop: (() => void) | undefined;
  private latest = 0;

  constructor(private readonly scope: Scope) {}

  current = () => this.view;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.stop = this.watch();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      this.stop?.();
      this.stop = undefined;
    };
  };

  async request<T>(path: string, body?: unknown): Promise<T> {
    const token = getSerametAccessToken();
    const response = await authenticatedFetch(`/api/seramet/item-counts${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        "x-seramet-tenant-id": this.scope.tenantId,
        "x-seramet-branch-id": this.scope.branchId,
        "x-seramet-user-id": this.scope.userId,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const answer = (await response.json().catch(() => ({}))) as T & { message?: string };
    if (!response.ok) throw new Error(answer.message || "Couldn't save. Try again.");
    return answer;
  }

  refresh = async () => {
    const asked = ++this.latest;
    try {
      const answer = await this.request<Omit<ItemCountsView, "loaded" | "error">>(
        `?branchId=${encodeURIComponent(this.scope.branchId)}`,
      );
      if (asked === this.latest) this.accept(answer);
    } catch {
      // The last numbers stay on screen; the server still checks every live sale.
      if (asked === this.latest)
        this.set({ ...this.view, error: "Couldn't refresh the numbers. Trying again soon." });
    }
  };

  /** Sends a change; the answer holds the new numbers. */
  change = async (path: string, body: Record<string, unknown>) => {
    const answer = await this.request<Omit<ItemCountsView, "loaded" | "error">>(path, {
      branchId: this.scope.branchId,
      ...body,
    });
    this.latest += 1;
    this.accept(answer);
  };

  private accept({ counts, settings, may }: Omit<ItemCountsView, "loaded" | "error">) {
    this.set({ loaded: true, error: "", counts, settings, may });
  }

  private set(view: ItemCountsView) {
    this.view = view;
    this.listeners.forEach((listener) => listener());
  }

  private watch() {
    let timer: number | undefined;
    const soon = (event: Event) => {
      if (timer !== undefined || !changesItemCounts((event as CustomEvent).detail)) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void this.refresh();
      }, LIVE_GAP_MS);
    };
    const shown = () => {
      if (document.visibilityState !== "hidden") void this.refresh();
    };
    void this.refresh();
    const poll = window.setInterval(shown, REFRESH_MS);
    window.addEventListener("seramet:realtime", soon);
    document.addEventListener("visibilitychange", shown);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(poll);
      window.removeEventListener("seramet:realtime", soon);
      document.removeEventListener("visibilitychange", shown);
    };
  }
}

const stores = new Map<string, CountsStore>();
const noSubscription = () => () => undefined;

export function useItemCounts() {
  const { activeTenantId, branchId, isAllBranches, currentUser } = useAppContext();
  const userId = currentUser.id;
  const store = useMemo(() => {
    if (isAllBranches || !branchId || !activeTenantId) return undefined;
    const key = `${activeTenantId}:${branchId}:${userId}`;
    const known =
      stores.get(key) ?? new CountsStore({ tenantId: activeTenantId, branchId, userId });
    stores.set(key, known);
    return known;
  }, [activeTenantId, branchId, isAllBranches, userId]);
  const read = useCallback(() => store?.current() ?? empty, [store]);
  const view = useSyncExternalStore(store?.subscribe ?? noSubscription, read, () => empty);
  return { ...view, store, branchId };
}
