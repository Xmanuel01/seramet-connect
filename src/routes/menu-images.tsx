import { ResponsiveTable } from "@/components/app/ResponsiveTable";
import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  History,
  Image as ImageIcon,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip } from "@/components/app/page-parts";
import { Btn } from "@/components/app/ui";
import { PhotoCredit } from "@/components/app/PhotoCredit";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { useAppContext } from "@/lib/app-context";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getSerametAccessToken } from "@/lib/access-token";
import { invalidateOperationalMenu } from "@/hooks/operational-menu-cache";
import { menuImageUploadFile } from "@/lib/menu-image-mapping";
import { categoryName } from "@/lib/menu-labels";
import { buildPhotoQuery } from "@/menu-images/matching";
import type {
  ImageHistory,
  ImageMenuItem,
  ImageSearch,
  PhotoCandidate,
  ProviderFilter,
  ProviderSetting,
} from "@/menu-images/types";
import { permissions } from "@/platform/permissions";

export const Route = createFileRoute("/menu-images")({
  head: () => ({ meta: [{ title: "Menu Image Manager - Seramet" }] }),
  component: MenuImages,
});
type Snapshot = {
  activity: {
    id: string;
    action: string;
    entity_id: string;
    actor_name: string;
    created_at: string;
  }[];
  providerUsage?: {
    provider: string;
    period: string;
    request_count: number;
    blocked_until: string | null;
    remaining: string | null;
  }[];
  items: ImageMenuItem[];
  searches: ImageSearch[];
  storageBytes: number;
  providers: { openverse: boolean; pexels: boolean; commons: boolean };
  providerSettings?: ProviderSetting[];
  sharedStorageBytes?: number;
  enabled: boolean;
  bulkLimit: number;
};
const field = "rounded-md border border-border bg-card px-3 py-2 text-sm min-w-0";
function ProviderControls({
  settings,
  onSave,
}: {
  settings: ProviderSetting[];
  onSave: (settings: ProviderSetting[]) => Promise<void>;
}) {
  const [draft, setDraft] = useState(settings);
  const [saving, setSaving] = useState(false);
  const signature = JSON.stringify(settings);
  useEffect(() => setDraft(JSON.parse(signature) as ProviderSetting[]), [signature]);
  const labels = {
    openverse: "Openverse",
    commons: "Wikimedia Commons",
    pexels: "Pexels",
    unsplash: "Unsplash",
    ai: "AI generation",
  };
  return (
    <form
      className="my-4 space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        setSaving(true);
        void onSave(draft).finally(() => setSaving(false));
      }}
    >
      {draft.map((setting) => (
        <div key={setting.provider} className="flex flex-wrap gap-3 items-center">
          <label className="flex items-center gap-2 text-sm min-w-48">
            <input
              type="checkbox"
              checked={setting.enabled}
              disabled={saving || ["ai", "unsplash"].includes(setting.provider)}
              onChange={(event) =>
                setDraft(
                  draft.map((s) =>
                    s.provider === setting.provider ? { ...s, enabled: event.target.checked } : s,
                  ),
                )
              }
            />
            {labels[setting.provider]}
          </label>
          <label className="text-sm flex items-center gap-2">
            Priority
            <select
              className={field}
              aria-label={`${labels[setting.provider]} priority`}
              value={setting.priority}
              disabled={saving}
              onChange={(event) => {
                const priority = Number(event.target.value);
                setDraft(
                  draft.map((s) =>
                    s.provider === setting.provider
                      ? { ...s, priority }
                      : s.priority === priority
                        ? { ...s, priority: setting.priority }
                        : s,
                  ),
                );
              }}
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        </div>
      ))}
      <button
        type="submit"
        disabled={saving}
        className="rounded-md bg-primary text-primary-foreground px-3 py-2 text-sm"
      >
        Save provider settings
      </button>
    </form>
  );
}
function Photo({ url, name }: { url?: string | null; name: string }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [url]);
  return (
    <div className="relative aspect-square overflow-hidden bg-secondary grid place-items-center rounded-md">
      <ImageIcon className="h-10 w-10 text-muted-foreground" aria-label={`${name}: no photo`} />
      {url && !broken && (
        <img
          src={url}
          alt={name}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="absolute inset-0 h-full w-full object-contain"
          onError={() => setBroken(true)}
        />
      )}
    </div>
  );
}
function searchReason(search: ImageSearch) {
  // Jobs queued by an older worker can still carry the original HTTP message.
  return search.retry_at && search.error === "Photo provider unavailable (429)"
    ? "Photo searches are temporarily rate limited"
    : search.error;
}

function photoStatus(entry: ImageMenuItem, search?: ImageSearch) {
  if (search?.retry_at) return "Waiting for provider";
  if (search?.status === "QUEUED") return "Waiting to search";
  if (search?.status === "SEARCHING") return "Searching";
  if (search?.status === "REVIEW") return "Photo to approve";
  if (search?.status === "NO_MATCH") return "No matching photo found";
  if (search?.status === "FAILED") return "Search failed";
  if (!entry.imageUrl) return "No photo";
  return search?.status === "APPROVED" ? "Photo approved" : "Photo added";
}

function MenuImages() {
  const app = useAppContext();
  const branchId = app.isAllBranches ? "" : app.branchId;
  const scope = `${app.activeTenantId}:${app.currentUser.id}:${branchId}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [snapshot, setSnapshot] = useState<{ scope: string; data: Snapshot } | null>(null);
  const data = snapshot?.scope === scope ? snapshot.data : null;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [category, setCategory] = useState("");
  const [term, setTerm] = useState("");
  const [mode, setMode] = useState("missing");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [focused, setFocused] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<ProviderFilter>("auto");
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [replace, setReplace] = useState(false);
  const [history, setHistory] = useState<ImageHistory[] | null>(null);
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [category, term, scope]);
  const can = (code: string) => app.permissions.includes(code);
  const canView = can(permissions.menuImagesView);
  const canApply = (entry: ImageMenuItem) =>
    can(permissions.menuImagesApprove) && (!entry.imageUrl || can(permissions.menuImagesReplace));
  const readVersion = useRef(0);
  const hasWork = data?.searches.some((entry) => ["QUEUED", "SEARCHING"].includes(entry.status));
  const headers = useMemo(() => {
    const token = getSerametAccessToken();
    return {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "x-seramet-user-id": app.currentUser.id,
      "x-seramet-tenant-id": app.activeTenantId,
      "x-seramet-branch-id": app.branchId,
      "x-seramet-branch-scope": app.isAllBranches ? "ALL" : "BRANCH",
      "x-seramet-role": app.role,
    };
  }, [app.activeTenantId, app.currentUser.id, app.branchId, app.role, app.isAllBranches]);
  const request = useCallback(
    async (payload?: unknown, extra = "", signal?: AbortSignal) => {
      const response = await authenticatedFetch(
        `/api/seramet/menu-images?branchId=${encodeURIComponent(branchId)}${extra}`,
        {
          headers:
            payload instanceof FormData
              ? headers
              : { ...headers, "Content-Type": "application/json" },
          signal,
          ...(payload
            ? {
                method: "POST",
                body: payload instanceof FormData ? payload : JSON.stringify(payload),
              }
            : {}),
        },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || result.error || "Image request failed");
      return result;
    },
    [headers, branchId],
  );
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const version = ++readVersion.current;
      const result = (await request(undefined, "", signal)) as Snapshot;
      if (version === readVersion.current && scopeRef.current === scope && !signal?.aborted)
        setSnapshot({ scope, data: result });
    },
    [request, scope],
  );
  useEffect(() => {
    setSnapshot(null);
    setSelected(new Set());
    setBusy(false);
    setFocused(null);
    setHistory(null);
    setChoices({});
    setError("");
  }, [refresh, canView]);
  useEffect(() => {
    if (!canView || busy) return;
    const controller = new AbortController();
    let loading = false;
    const load = () => {
      if (document.hidden || loading) return;
      loading = true;
      void refresh(controller.signal)
        .catch((cause: Error) => {
          if (!controller.signal.aborted) setError(cause.message);
        })
        .finally(() => {
          loading = false;
        });
    };
    if (!data) load();
    const interval = hasWork ? setInterval(load, 5000) : undefined;
    document.addEventListener("visibilitychange", load);
    return () => {
      controller.abort();
      clearInterval(interval);
      document.removeEventListener("visibilitychange", load);
    };
  }, [refresh, data, canView, hasWork, busy]);
  const work = async (operation: () => Promise<unknown>, readOnly = false) => {
    setBusy(true);
    setError("");
    const startedScope = scope;
    try {
      await operation();
      if (readOnly) return;
      invalidateOperationalMenu();
      if (scopeRef.current === startedScope) await refresh();
    } catch (cause) {
      if (scopeRef.current === startedScope)
        setError(cause instanceof Error ? cause.message : "Image operation failed");
    } finally {
      if (scopeRef.current === startedScope) setBusy(false);
    }
  };
  const latest = new Map<string, ImageSearch>();
  for (const search of data?.searches ?? [])
    if (!latest.has(search.item_id)) latest.set(search.item_id, search);
  const items = data?.items ?? [];
  const shown = items.filter(
    (item) =>
      (!category || item.category === category) &&
      (!term || item.name.toLowerCase().includes(term.toLowerCase())),
  );
  const targets = (
    mode === "selected"
      ? shown.filter((item) => selected.has(item.id))
      : mode === "missing"
        ? shown.filter((item) => !item.imageUrl)
        : shown
  ).filter(
    (entry) => !["REVIEW", "QUEUED", "SEARCHING"].includes(latest.get(entry.id)?.status ?? ""),
  );
  const queued = [...latest.values()].filter((search) =>
    ["QUEUED", "SEARCHING"].includes(search.status),
  );
  const review = [...latest.values()].filter((search) => search.status === "REVIEW");
  const failed = [...latest.values()].filter((search) => search.status === "FAILED");
  const noMatch = [...latest.values()].filter((search) => search.status === "NO_MATCH");
  const waiting = queued
    .filter((row) => row.retry_at)
    .sort((a, b) => a.retry_at!.localeCompare(b.retry_at!));
  const next = waiting[0];
  const active = [...latest.values()].filter((row) => row.status !== "CANCELLED");
  const completed = active.length - queued.length - failed.length;
  const progress = active.length ? Math.floor((100 * completed) / active.length) : 0;
  const withImages = items.filter((item) => item.imageUrl).length;
  const item = items.find((entry) => entry.id === focused);
  const search = item ? latest.get(item.id) : undefined;
  const chosen = search?.candidates.find((photo) => photo.id === choices[search.id]);
  const open = (target: ImageMenuItem) => {
    setFocused(target.id);
    setQuery(latest.get(target.id)?.query || buildPhotoQuery(target));
    setReplace(false);
    setHistory(null);
  };
  const queue = (ids: string[], custom?: string, retryFailed = false) =>
    work(async () => {
      const batchSize = data?.bulkLimit ?? 200;
      for (let start = 0; start < ids.length; start += batchSize) {
        if (scopeRef.current !== scope) return;
        await request({
          action: "search",
          ids: ids.slice(start, start + batchSize),
          branchId,
          provider: retryFailed ? "auto" : provider,
          retryFailed,
          ...(custom ? { query: custom } : {}),
        });
      }
    });
  const approve = (
    target: ImageMenuItem,
    result: ImageSearch,
    candidate: PhotoCandidate,
    replacement = false,
  ) =>
    request({
      action: "approve",
      searchId: result.id,
      candidateId: candidate.id,
      branchId,
      expectedImage: target.imageUrl,
      replace: replacement,
    });
  const upload = async (file: File, target: ImageMenuItem) =>
    work(async () => {
      if (file.size > 5 * 1024 * 1024) throw new Error("Choose a photograph under 5 MB");
      if (target.imageUrl && !window.confirm(`Replace the photo for ${target.name}?`)) return;
      const form = new FormData();
      form.set("itemId", target.id);
      form.set("branchId", branchId);
      form.set("expectedImage", target.imageUrl ?? "");
      form.set("replace", String(Boolean(target.imageUrl)));
      form.set("image", await menuImageUploadFile(file, 800, 0.8));
      form.set("thumbnail", await menuImageUploadFile(file, 300, 0.76));
      await request(form);
    });
  if (!can(permissions.menuImagesView))
    return (
      <AppShell title="Image Manager">
        <p>Menu image access is required.</p>
      </AppShell>
    );
  return (
    <AppShell
      title="Image Manager"
      subtitle={app.isAllBranches ? "Shared restaurant photographs" : app.branch}
    >
      <div className="space-y-5 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <a href="/menu-import" className="text-sm text-primary underline">
            Menu management
          </a>
          <Btn disabled={busy} onClick={() => void work(() => refresh(), true)}>
            <RefreshCw size={16} /> Refresh
          </Btn>
        </div>
        {error && (
          <p role="alert" className="rounded-md bg-danger-soft p-3 text-danger">
            {error}
          </p>
        )}
        {!data && <p role="status">Loading menu photographs...</p>}
        {data && (
          <>
            <TotalsStrip
              items={[
                { label: "With photos", value: `${withImages} of ${items.length}` },
                { label: "Awaiting approval", value: review.length, warn: review.length > 0 },
                { label: "Failed searches", value: failed.length, warn: failed.length > 0 },
              ]}
            />
            {!data.enabled && (
              <p className="bg-warning-soft p-3 rounded-md">
                Photo search isn't set up yet. You can still upload your own photos.
              </p>
            )}
            <div className="flex flex-wrap gap-2 items-center">
              <input
                aria-label="Search menu items"
                placeholder="Search menu items"
                className={field}
                value={term}
                onChange={(event) => {
                  setTerm(event.target.value);
                  setPage(1);
                }}
              />
              <select
                aria-label="Category"
                className={field}
                value={category}
                onChange={(event) => {
                  setCategory(event.target.value);
                  setPage(1);
                }}
              >
                <option value="">All categories</option>
                {[...new Set(items.map((entry) => entry.category))].sort().map((name) => (
                  <option key={name} value={name}>
                    {categoryName(name)}
                  </option>
                ))}
              </select>
              <select
                aria-label="Generate scope"
                className={field}
                value={mode}
                onChange={(event) => setMode(event.target.value)}
              >
                <option value="missing">Missing photos</option>
                <option value="all">All filtered items</option>
                <option value="selected">Selected items</option>
              </select>
              <Btn
                variant="primary"
                disabled={
                  busy ||
                  !data.enabled ||
                  !targets.length ||
                  !can(permissions.menuImagesSearch) ||
                  (targets.length > 1 && !can(permissions.menuImagesBulk))
                }
                onClick={() => void queue(targets.map((entry) => entry.id))}
              >
                <ImageIcon size={16} /> Generate Images ({targets.length})
              </Btn>
            </div>
            {data.enabled && data.providers.openverse && (
              <p className="text-sm">
                Photo search uses{" "}
                <a
                  href="https://openverse.org"
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  Openverse
                </a>
                . Openverse does not endorse or certify Seramet.
              </p>
            )}
            {active.length > 0 && (
              <div className="border-y border-border py-3 space-y-2">
                <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                  <span>Queued: {queued.length - waiting.length}</span>
                  {next && <span>Waiting: {waiting.length}</span>}
                  <span>
                    Completed: {completed}/{active.length}
                  </span>
                  <span>Review: {review.length}</span>
                  <span>No match: {noMatch.length}</span>
                  <span>Failed: {failed.length}</span>
                  <span>{progress}%</span>
                </div>
                <progress
                  aria-label="Image search progress"
                  max={active.length}
                  value={completed}
                  className="w-full h-2 accent-primary"
                />
                {next?.retry_at && (
                  <p role="status" className="text-sm text-warning">
                    {searchReason(next)}. Next automatic retry:{" "}
                    {new Date(next.retry_at).toLocaleString()}.
                  </p>
                )}
                {!!failed.length && (
                  <p className="text-sm text-destructive">
                    {failed.length} {failed.length === 1 ? "search needs" : "searches need"} a
                    retry. {failed[0]?.error}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <Btn
                    disabled={
                      busy ||
                      !queued.length ||
                      !can(permissions.menuImagesSearch) ||
                      !can(permissions.menuImagesBulk)
                    }
                    onClick={() => void work(() => request({ action: "cancelPending", branchId }))}
                  >
                    <X size={14} /> Cancel pending
                  </Btn>
                  <Btn
                    disabled={
                      busy ||
                      !data.enabled ||
                      !failed.length ||
                      !can(permissions.menuImagesSearch) ||
                      (failed.length > 1 && !can(permissions.menuImagesBulk))
                    }
                    onClick={() =>
                      void queue(
                        failed.map((result) => result.item_id),
                        undefined,
                        true,
                      )
                    }
                  >
                    <RefreshCw size={14} /> Retry failed
                  </Btn>
                  <Btn
                    disabled={
                      busy ||
                      !can(permissions.menuImagesApprove) ||
                      !can(permissions.menuImagesBulk) ||
                      !items.some(
                        (entry) =>
                          selected.has(entry.id) &&
                          canApply(entry) &&
                          latest.get(entry.id)?.status === "REVIEW" &&
                          latest.get(entry.id)?.candidates.length,
                      )
                    }
                    onClick={() =>
                      void work(async () => {
                        for (const target of items.filter((entry) => selected.has(entry.id))) {
                          if (scopeRef.current !== scope) return;
                          if (!canApply(target)) continue;
                          const result = latest.get(target.id);
                          const photo =
                            result?.candidates.find((entry) => entry.id === choices[result.id]) ??
                            result?.candidates[0];
                          if (result?.status === "REVIEW" && photo) {
                            if (
                              target.imageUrl &&
                              !window.confirm(`Replace the photo for ${target.name}?`)
                            )
                              continue;
                            await approve(target, result, photo, Boolean(target.imageUrl));
                          }
                        }
                      })
                    }
                  >
                    <Check size={14} /> Approve selected photos
                  </Btn>
                </div>
              </div>
            )}
            <div className="flex items-center justify-between text-sm gap-2">
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  checked={shown.length > 0 && shown.every((entry) => selected.has(entry.id))}
                  onChange={(event) =>
                    setSelected(
                      event.target.checked ? new Set(shown.map((entry) => entry.id)) : new Set(),
                    )
                  }
                />
                Select filtered items
              </label>
              <span>{selected.size} selected</span>
            </div>
            <div className="grid grid-cols-1 gap-4 min-[450px]:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {shown.slice((page - 1) * 24, page * 24).map((entry) => {
                const result = latest.get(entry.id);
                const suggestion =
                  result?.status === "REVIEW"
                    ? (result.candidates.find((photo) => photo.id === choices[result.id]) ??
                      result.candidates[0])
                    : undefined;
                return (
                  <article
                    key={entry.id}
                    className="min-w-0 rounded-lg border border-border bg-card p-3 max-sm:flex max-sm:flex-wrap max-sm:gap-x-3"
                  >
                    <div className="mb-2 flex min-w-0 flex-1 items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h2 className="text-sm font-semibold break-words">{entry.name}</h2>
                        <p className="text-xs text-muted-foreground">
                          {categoryName(entry.category)}
                        </p>
                        <p className="mt-1 text-xs">{photoStatus(entry, result)}</p>
                      </div>
                      <input
                        aria-label={`Select ${entry.name}`}
                        type="checkbox"
                        checked={selected.has(entry.id)}
                        onChange={(event) =>
                          setSelected((previous) => {
                            const next = new Set(previous);
                            if (event.target.checked) next.add(entry.id);
                            else next.delete(entry.id);
                            return next;
                          })
                        }
                      />
                    </div>
                    {entry.imageUrl && (
                      <div className="max-sm:order-first max-sm:w-20">
                        <Photo url={entry.imageUrl} name={entry.name} />
                      </div>
                    )}
                    <div className="hidden max-sm:block max-sm:basis-full" />
                    <PhotoCredit credit={entry.imageCredit} />
                    {entry.branches.length > 1 && (
                      <p className="mt-2 text-xs text-muted-foreground break-words">
                        {entry.branches.map((b) => b.name).join(", ")}
                      </p>
                    )}
                    {result?.error && (
                      <p
                        className={`mt-1 text-xs break-words ${result.retry_at ? "text-warning" : "text-destructive"}`}
                      >
                        {searchReason(result)}
                        {result.retry_at &&
                          ` · Retry: ${new Date(result.retry_at).toLocaleString()}`}
                      </p>
                    )}
                    {suggestion && (
                      <div className="mt-2 flex gap-2 items-center">
                        <img
                          className="h-10 w-10 object-contain"
                          alt="Selected proposal"
                          src={suggestion.thumbnailUrl}
                          loading="lazy"
                        />
                        <div className="min-w-0">
                          <button
                            type="button"
                            className="text-xs underline"
                            onClick={() => open(entry)}
                          >
                            Review suggested photo
                          </button>
                          <PhotoCredit credit={{ ...suggestion, representative: true }} />
                        </div>
                      </div>
                    )}
                    <div className="mt-3 flex flex-wrap gap-2 max-sm:basis-full">
                      <Btn
                        title="Search and review photos"
                        aria-label={`Search photo for ${entry.name}`}
                        disabled={busy || !can(permissions.menuImagesSearch)}
                        onClick={() => open(entry)}
                      >
                        <Search size={16} />
                      </Btn>
                      <label
                        title="Upload custom photograph"
                        className={`${field} cursor-pointer ${!can(permissions.menuImagesUpload) ? "hidden" : ""}`}
                      >
                        <Upload size={16} />
                        <input
                          aria-label={`Upload photo for ${entry.name}`}
                          type="file"
                          accept="image/jpeg,image/png,image/webp"
                          className="sr-only"
                          disabled={busy || !canApply(entry) || !can(permissions.menuImagesUpload)}
                          onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            if (file) void upload(file, entry);
                          }}
                        />
                      </label>
                      <Btn
                        title="Photo history"
                        aria-label={`History for ${entry.name}`}
                        disabled={busy}
                        onClick={() => {
                          open(entry);
                          void work(async () => {
                            const response = await request(
                              undefined,
                              `&history=${encodeURIComponent(entry.id)}`,
                            );
                            if (scopeRef.current === scope) setHistory(response.history);
                          }, true);
                        }}
                      >
                        <History size={16} />
                      </Btn>
                      {entry.imageUrl && (
                        <Btn
                          title="Remove photo"
                          aria-label={`Remove photo for ${entry.name}`}
                          disabled={busy || !can(permissions.menuImagesDelete)}
                          onClick={() => {
                            if (
                              window.confirm(`Remove ${entry.name}'s photo? It remains in history.`)
                            )
                              void work(() =>
                                request({
                                  action: "remove",
                                  itemId: entry.id,
                                  branchId,
                                  expectedImage: entry.imageUrl,
                                }),
                              );
                          }}
                        >
                          <Trash2 size={16} />
                        </Btn>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
            {!shown.length && (
              <p className="py-10 text-center text-muted-foreground">No menu items match.</p>
            )}
            <div className="flex justify-between items-center gap-2">
              <Btn disabled={page <= 1} onClick={() => setPage(page - 1)}>
                Previous
              </Btn>
              <span className="text-sm">
                {page} / {Math.max(1, Math.ceil(shown.length / 24))}
              </span>
              <Btn disabled={page * 24 >= shown.length} onClick={() => setPage(page + 1)}>
                Next
              </Btn>
            </div>
            <footer className="border-t pt-3 text-xs text-muted-foreground flex flex-wrap gap-3">
              <a
                href="https://commons.wikimedia.org"
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                Wikimedia Commons
              </a>
              <span>Photo storage: {(data.storageBytes / 1024 / 1024).toFixed(1)} MB</span>
            </footer>
            <details className="border-t border-border py-3">
              <summary className="cursor-pointer text-sm font-medium">
                Recent photo activity
              </summary>
              <ul className="mt-3 space-y-2 text-xs">
                {data.activity?.map((entry) => (
                  <li key={entry.id} className="flex flex-wrap gap-2">
                    <span>{entry.action.replace("MENU_IMAGE_", "").replaceAll("_", " ")}</span>
                    <span>{entry.actor_name}</span>
                    <time>{new Date(entry.created_at).toLocaleString()}</time>
                  </li>
                ))}
              </ul>
            </details>
            {data.providerUsage && (
              <details className="border-t border-border py-3">
                <summary className="cursor-pointer text-sm font-medium">
                  Platform photo-provider usage
                </summary>
                <p className="my-2 text-xs">
                  Shared library storage:{" "}
                  {((data.sharedStorageBytes ?? 0) / 1024 / 1024).toFixed(1)} MB
                </p>
                {data.providerSettings && (
                  <ProviderControls
                    settings={data.providerSettings}
                    onSave={async (settings) => {
                      await work(() => request({ action: "providers", settings }));
                    }}
                  />
                )}
                <div className="mt-3 overflow-x-auto">
                  <ResponsiveTable className="w-full text-xs">
                    <thead>
                      <tr>
                        <th className="text-left">Provider</th>
                        <th className="text-left">Period</th>
                        <th>Requests / bytes</th>
                        <th>Provider remaining</th>
                        <th>Suspended until</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.providerUsage.map((entry, index) => (
                        <tr key={index}>
                          <td>{entry.provider}</td>
                          <td>{entry.period}</td>
                          <td className="text-center">{entry.request_count}</td>
                          <td className="text-center">{entry.remaining ?? "-"}</td>
                          <td>{entry.blocked_until ?? "-"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </ResponsiveTable>
                </div>
              </details>
            )}
          </>
        )}
      </div>
      <Dialog
        open={Boolean(item)}
        onOpenChange={(value) => {
          if (!value) setFocused(null);
        }}
      >
        <DialogContent className="max-w-5xl max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{item?.name}</DialogTitle>
            <DialogDescription>{item && categoryName(item.category)}</DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="rounded-md bg-danger-soft p-3 text-danger">
              {error}
            </p>
          )}
          {search?.status === "APPROVED" && (
            <p role="status" className="text-sm text-primary">
              Photo approved and applied.
            </p>
          )}
          {item && (
            <>
              {history ? (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  {history.map((entry) => (
                    <div key={entry.id} className="space-y-2">
                      <Photo url={entry.imageUrl} name={item.name} />
                      <PhotoCredit credit={entry.credit} />
                      <p className="text-xs">
                        {entry.action} · {new Date(entry.created_at).toLocaleString()}
                      </p>
                      <Btn
                        disabled={
                          busy ||
                          !entry.imageUrl ||
                          !can(permissions.menuImagesReplace) ||
                          !can(permissions.menuImagesApprove)
                        }
                        onClick={() =>
                          void work(() =>
                            request({
                              action: "restore",
                              itemId: item.id,
                              branchId,
                              historyId: entry.id,
                              expectedImage: item.imageUrl,
                            }),
                          )
                        }
                      >
                        Restore
                      </Btn>
                    </div>
                  ))}
                  {!history.length && <p>No previous photographs.</p>}
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap gap-2">
                    <input
                      aria-label="Photo search query"
                      value={query}
                      maxLength={200}
                      onChange={(event) => setQuery(event.target.value)}
                      className={`${field} flex-1`}
                    />
                    <select
                      aria-label="Photo provider"
                      value={provider}
                      className={field}
                      onChange={(event) => setProvider(event.target.value as ProviderFilter)}
                    >
                      <option value="auto">Automatic fallback</option>
                      <option value="openverse" disabled={!data?.providers.openverse}>
                        Openverse
                      </option>
                      <option value="pexels" disabled={!data?.providers.pexels}>
                        Pexels{!data?.providers.pexels ? " (not configured)" : ""}
                      </option>
                      <option value="commons" disabled={!data?.providers.commons}>
                        Wikimedia Commons
                      </option>
                    </select>
                    <Btn
                      disabled={
                        busy ||
                        !data?.enabled ||
                        search?.status === "QUEUED" ||
                        search?.status === "SEARCHING" ||
                        query.trim().length < 2 ||
                        !can(permissions.menuImagesSearch)
                      }
                      onClick={() => void queue([item.id], query)}
                    >
                      <Search size={16} /> Search again
                    </Btn>
                  </div>
                  {search?.error && (
                    <p role="status" className="text-sm text-warning">
                      {searchReason(search)}
                    </p>
                  )}
                  {search && ["QUEUED", "SEARCHING"].includes(search.status) && (
                    <p role="status">
                      {search.retry_at
                        ? `Automatic retry: ${new Date(search.retry_at).toLocaleString()}`
                        : "Searching photographs..."}
                    </p>
                  )}
                  {item.imageUrl && (
                    <div className="max-w-36">
                      <p className="text-xs mb-2">Current photo</p>
                      <Photo url={item.imageUrl} name={item.name} />
                      <PhotoCredit credit={item.imageCredit} />
                    </div>
                  )}
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {search?.candidates.map((candidate) => (
                      <div
                        key={candidate.id}
                        className={`rounded-lg border p-2 ${chosen?.id === candidate.id ? "border-primary ring-1 ring-primary" : "border-border"}`}
                      >
                        <button
                          className="w-full text-left"
                          aria-label={`Choose ${candidate.title}`}
                          aria-pressed={chosen?.id === candidate.id}
                          onClick={() =>
                            setChoices((previous) => ({ ...previous, [search.id]: candidate.id }))
                          }
                        >
                          <Photo url={candidate.thumbnailUrl} name={candidate.title} />
                          <span className="text-xs line-clamp-2 mt-2">{candidate.title}</span>
                        </button>
                        <PhotoCredit credit={{ ...candidate, representative: true }} />
                        <a
                          className="text-xs underline"
                          href={candidate.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Source and full preview
                        </a>
                      </div>
                    ))}
                  </div>
                  {item.imageUrl && (
                    <label className="flex gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={replace}
                        onChange={(event) => setReplace(event.target.checked)}
                      />
                      Replace the current photo
                    </label>
                  )}
                  <div className="flex flex-wrap justify-end gap-2">
                    <Btn
                      disabled={
                        busy || search?.status !== "REVIEW" || !can(permissions.menuImagesSearch)
                      }
                      onClick={() =>
                        void work(() =>
                          request({ action: "reject", searchId: search!.id, branchId }),
                        )
                      }
                    >
                      Reject suggestions
                    </Btn>
                    <Btn onClick={() => setFocused(null)}>Skip</Btn>
                    <Btn
                      variant="primary"
                      disabled={
                        busy ||
                        !chosen ||
                        !search ||
                        search.status !== "REVIEW" ||
                        !can(permissions.menuImagesApprove) ||
                        Boolean(item.imageUrl && (!replace || !can(permissions.menuImagesReplace)))
                      }
                      onClick={() => void work(() => approve(item, search!, chosen!, replace))}
                    >
                      <Check size={16} />
                      Approve and apply
                    </Btn>
                  </div>
                </>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
