import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Toggle, ViewChips, filterFieldClass, filterLabelClass } from "@/components/app/page-parts";
import { RecordList, RecordSearch } from "@/components/app/RecordList";
import { DurationSelect } from "@/components/app/DurationSelect";
import { Btn, Status } from "@/components/app/ui";
import { formatMoney } from "@/lib/currency";
import { plainStatus } from "@/lib/plain-status";
import { availabilityTargets } from "@/integrations/marketplace/availability-scope";
import {
  describeAvailability,
  manualAttempt,
  type AvailabilityOutcome,
  type ManualAttempt,
} from "@/integrations/marketplace/manual-actions";
import type { StoreMenuChange } from "@/integrations/marketplace/marketplace-service";
import {
  dishUpdate,
  restorationTime,
  type AvailabilityDuration,
} from "@/integrations/marketplace/operations-view";
import { storeMenuPlan } from "@/integrations/marketplace/store-menu-plan";
import {
  parseMarketplaceConnectionConfig,
  type MarketplaceSyncPreview,
  type NormalizedMarketplaceMenu,
} from "@/integrations/marketplace/types";
import type { ExternalResourceMapping } from "@/integrations/runtime/models";
import type { IntegrationConnection, ProviderDefinition } from "@/platform/types";

type BranchDish = { id: string; name: string; category: string; price: number };
type AppMenu = {
  menu: NormalizedMarketplaceMenu;
  preview: MarketplaceSyncPreview;
  changes: StoreMenuChange[];
};

/** What staff changed on the screen and have not sent yet. */
type Edit = {
  sold?: boolean;
  soldOut?: boolean;
  until?: AvailabilityDuration;
  everyStore?: boolean;
  price?: number;
};
export type StoreMenuEdits = Record<string, Edit>;

type Row = {
  id: string;
  dishId: string;
  kind: "ITEM" | "MODIFIER";
  name: string;
  category: string;
  sold: boolean;
  soldOut: boolean;
  price: number;
  backAt: string | undefined;
  /** The app already has it, so its price and stock can change on their own. */
  linked: boolean;
  update: ReturnType<typeof dishUpdate>;
  waiting: boolean;
  saved: { sold: boolean; soldOut: boolean; price: number };
};

const views = [
  { key: "ALL", label: "All" },
  { key: "ON", label: "On" },
  { key: "OFF", label: "Off" },
  { key: "OUT", label: "Sold out" },
  { key: "WAITING", label: "Not sent" },
  { key: "EXTRAS", label: "Extras" },
] as const;
type View = (typeof views)[number]["key"];

const backWords = { today: "Tomorrow", manual: "When I put it back" };

/**
 * One store's menu on a delivery app: which dishes it sells, their prices there and what is sold
 * out. Nothing reaches the app until the button at the bottom is pressed.
 */
export function StoreMenu({
  connection,
  provider,
  connections,
  providers,
  branchId,
  headers,
  currency,
  timeZone,
  mappings,
  canEdit,
  edits,
  onEdits,
  onSent,
}: {
  connection: IntegrationConnection;
  provider: ProviderDefinition | undefined;
  /** The branch's stores, for a dish that is sold out everywhere. */
  connections: IntegrationConnection[];
  providers: ProviderDefinition[];
  branchId: string;
  headers: Record<string, string>;
  currency: string;
  timeZone: string;
  mappings: ExternalResourceMapping[];
  canEdit: boolean;
  /** Kept by the page, so looking at the orders doesn't lose them. */
  edits: StoreMenuEdits;
  onEdits: (change: (edits: StoreMenuEdits) => StoreMenuEdits) => void;
  onSent: () => Promise<void>;
}) {
  const connectionId = connection.id;
  const app = provider?.displayName ?? "the app";
  const config = parseMarketplaceConnectionConfig(connection.configuration);
  const supports = (capability: ProviderDefinition["capabilities"][number]) =>
    Boolean(provider?.capabilities.includes(capability));
  const can = {
    menu: canEdit && supports("SYNC_MENU"),
    prices: canEdit && supports("SYNC_PRICES") && config.priceSyncEnabled,
    stock: canEdit && supports("SYNC_AVAILABILITY") && config.availabilitySyncEnabled,
  };
  const [dishes, setDishes] = useState<BranchDish[]>();
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [appMenu, setAppMenu] = useState<AppMenu>();
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<View>("ALL");
  const [category, setCategory] = useState("");
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState("");
  const [ticked, setTicked] = useState<string[]>([]);
  const attempts = useRef<Record<string, ManualAttempt>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const call = useCallback(
    async <T,>(path: string, body?: unknown) => {
      const response = await fetch(`/api/seramet/integrations/marketplace/${path}`, {
        headers,
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
      const payload = (await response.json().catch(() => ({}))) as T & {
        ok?: boolean;
        message?: string;
      };
      if (!response.ok || payload.ok === false)
        throw new Error(payload.message ?? "Something went wrong. Try again.");
      return payload;
    },
    [headers],
  );
  const query = `connectionId=${encodeURIComponent(connectionId)}`;
  const readAppMenu = useCallback(() => call<AppMenu>(`menu-preview?${query}`), [call, query]);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const { menu } = await call<{
        menu: { items: BranchDish[]; selectedItemIds: string[] | null };
      }>(`store-menu?${query}`);
      if (!mounted.current) return;
      setDishes(menu.items);
      setChosen(menu.selectedItemIds);
    } catch (error) {
      if (!mounted.current) return;
      setFailed(true);
      setProblem(messageOf(error));
      return;
    }
    if (!canEdit) return;
    try {
      const next = await readAppMenu();
      if (!mounted.current) return;
      setAppMenu(next);
      setProblem("");
    } catch (error) {
      if (!mounted.current) return;
      setAppMenu(undefined);
      setProblem(messageOf(error));
    }
  }, [call, canEdit, query, readAppMenu]);
  useEffect(() => {
    void load();
  }, [load]);

  // An app that takes no menu from here would show its own dishes as changes for ever.
  const changes = useMemo(
    () =>
      (appMenu?.changes ?? []).filter(
        ({ kind }) =>
          can.menu || (kind === "PRICE" && can.prices) || (kind === "STOCK" && can.stock),
      ),
    [appMenu, can.menu, can.prices, can.stock],
  );
  const rows = useMemo(() => {
    const own = mappings.filter((mapping) => mapping.connectionId === connectionId);
    const selected = chosen && new Set(chosen);
    const waiting = new Set(changes.map((change) => change.internalId));
    const row = (
      kind: Row["kind"],
      dishId: string,
      name: string,
      dishCategory: string,
      sold: boolean,
      branchPrice: number,
    ): Row => {
      const mapping = own.find((row) => row.resourceType === kind && row.internalId === dishId);
      const onApp =
        kind === "ITEM"
          ? appMenu?.menu.items.find((item) => item.internalId === dishId)
          : undefined;
      const wanted = mapping?.metadata["availabilityOverride"] as
        { available?: boolean; restoreAt?: string } | undefined;
      const saved = {
        sold,
        soldOut: !(wanted?.available ?? onApp?.available ?? true),
        price: onApp?.price ?? branchPrice,
      };
      const id = `${kind}:${dishId}`;
      const edit = edits[id];
      return {
        id,
        dishId,
        kind,
        name,
        category: dishCategory,
        sold: edit?.sold ?? saved.sold,
        soldOut: edit?.soldOut ?? saved.soldOut,
        price: edit?.price ?? saved.price,
        backAt: edit?.soldOut === undefined && saved.soldOut ? wanted?.restoreAt : undefined,
        linked: Boolean(mapping && ["MAPPED", "AUTO_MATCHED"].includes(mapping.status)),
        update: dishUpdate(mapping),
        waiting: Boolean(edit) || (kind === "ITEM" && waiting.has(dishId)),
        saved,
      };
    };
    return [
      ...(dishes ?? []).map((dish) =>
        row(
          "ITEM",
          dish.id,
          dish.name,
          plainStatus(dish.category),
          !selected || selected.has(dish.id),
          dish.price,
        ),
      ),
      ...(dishes ? own : [])
        .filter((mapping) => mapping.resourceType === "MODIFIER" && mapping.status !== "DISABLED")
        .map((mapping) =>
          row(
            "MODIFIER",
            mapping.internalId,
            String(mapping.metadata["displayName"] ?? mapping.internalId),
            "",
            true,
            0,
          ),
        ),
    ];
  }, [appMenu, changes, chosen, connectionId, dishes, edits, mappings]);

  const change = (row: Row, patch: Edit) =>
    onEdits((current) => {
      const next = { ...current[row.id], ...patch };
      if (next.sold === row.saved.sold) delete next.sold;
      if (next.price === row.saved.price) delete next.price;
      // Sold out again with another end is a change; in stock again isn't.
      if (next.soldOut === row.saved.soldOut && !(next.soldOut && patch.until)) {
        delete next.soldOut;
        delete next.until;
        delete next.everyStore;
      }
      const { [row.id]: _old, ...others } = current;
      return Object.keys(next).length ? { ...others, [row.id]: next } : others;
    });
  const changeStock = (row: Row, soldOut: boolean) =>
    change(row, {
      soldOut,
      // Put back to how it was, it is no change at all.
      ...(soldOut && !row.saved.soldOut ? { until: config.defaultUnavailableDuration } : {}),
    });

  const items = rows.filter((row) => row.kind === "ITEM");
  const extras = rows.filter((row) => row.kind === "MODIFIER");
  const removed = changes.filter(
    (change) => change.kind === "OFF" && !items.some((row) => row.dishId === change.internalId),
  );
  const waitingCount = rows.filter((row) => row.waiting).length + removed.length;
  const sending = rows.filter((row) => row.update === "SENDING").length;
  const categories = [...new Set(items.map((row) => row.category))].sort((a, b) =>
    a.localeCompare(b),
  );
  const term = search.trim().toLowerCase();
  const shown = (view === "EXTRAS" ? extras : view === "WAITING" ? rows : items)
    .filter(
      (row) =>
        view === "ALL" ||
        view === "EXTRAS" ||
        (view === "ON" && row.sold) ||
        (view === "OFF" && !row.sold) ||
        (view === "OUT" && row.sold && row.soldOut) ||
        (view === "WAITING" && row.waiting),
    )
    .filter((row) => !category || view === "EXTRAS" || row.category === category)
    .filter((row) => !term || `${row.name} ${row.category}`.toLowerCase().includes(term))
    .sort((a, b) => a.name.localeCompare(b.name));
  const tickedRows = shown.filter((row) => ticked.includes(row.id));
  // A whole category can be changed at once on a phone, where there are no tick boxes.
  const group = tickedRows.length ? tickedRows : category && view !== "EXTRAS" ? shown : [];

  const targets = (everyStore: boolean, resourceType: Row["kind"]) =>
    availabilityTargets({
      connections,
      providers,
      tenantId: connection.tenantId,
      branchId,
      selectedConnectionId: connectionId,
      allMarketplaces: everyStore,
      resourceType,
    });
  const storeCount = targets(true, "ITEM").length;
  const stockEditable = (row: Row) =>
    can.stock && row.linked && (row.kind === "ITEM" || supports("SYNC_MODIFIERS"));
  const soldEditable = canEdit && dishes !== undefined;

  const send = async () => {
    setBusy(true);
    setNotice("");
    const problems: string[] = [];
    try {
      const edited = rows.filter((row) => edits[row.id]);
      const leaving = new Map(
        [
          ...items.filter((row) => row.linked && row.saved.sold && !row.sold),
          ...changes
            .filter((change) => change.kind === "OFF")
            .filter((change) => !items.some((row) => row.dishId === change.internalId && row.sold))
            .map((change) => ({ dishId: change.internalId, name: change.name })),
        ].map((dish) => [dish.dishId, dish.name] as const),
      );
      if (leaving.size && !window.confirm(takeOffQuestion([...leaving.values()], app))) return;

      if (edited.some((row) => edits[row.id]?.sold !== undefined)) {
        const itemIds = items.filter((row) => row.sold).map((row) => row.dishId);
        if (!itemIds.length) throw new Error("Leave at least one dish on.");
        await call("store-menu", { connectionId, itemIds });
        setChosen(itemIds);
        onEdits((current) =>
          without(
            current,
            edited.map((row) => row.id),
            ["sold"],
          ),
        );
      }

      for (const row of edited.filter((row) => row.sold)) {
        const edit = edits[row.id]!;
        if (edit.price !== undefined) {
          try {
            await call("price", {
              connectionId,
              internalItemId: row.dishId,
              price: edit.price,
              currency,
            });
            onEdits((current) => without(current, [row.id], ["price"]));
          } catch (error) {
            problems.push(`${row.name}: ${messageOf(error)}`);
          }
        }
        if (edit.soldOut !== undefined) {
          const error = await sendStock(row, edit);
          if (error) problems.push(`${row.name}: ${error}`);
          else onEdits((current) => without(current, [row.id], ["soldOut", "until", "everyStore"]));
        }
      }
      // A dish taken off needs no price or stock there.
      onEdits((current) =>
        without(
          current,
          edited.filter((row) => !row.sold).map((row) => row.id),
          ["price", "soldOut", "until", "everyStore"],
        ),
      );

      const fresh = await readAppMenu();
      if (
        can.menu &&
        fresh.changes.some((row) => row.kind === "OFF" && !leaving.has(row.internalId))
      ) {
        setAppMenu(fresh);
        throw new Error("The menu changed meanwhile. Check it and send again.");
      }
      const plan = storeMenuPlan(fresh.changes, can);
      if (plan.publish) {
        if (fresh.preview.counts.conflicts > 0)
          throw new Error(
            `${names(
              fresh.preview.operations
                .filter((row) => row.operation === "CONFLICT")
                .map((row) => row.name),
            )}: linked to more than one dish on ${app}. Fix the link in Settings first.`,
          );
        await call("menu-sync", {
          connectionId,
          confirmedMenuHash: fresh.preview.menuHash,
          allowDestructive: fresh.preview.destructive,
        });
      }
      for (const id of plan.prices) {
        const dish = fresh.menu.items.find((item) => item.internalId === id);
        if (dish)
          await call("price", {
            connectionId,
            internalItemId: id,
            price: dish.price,
            currency: fresh.menu.currency,
          });
      }
      if (plan.stock) await call("availability-sync", { connectionId });
      setNotice(problems.length ? problems.join(" ") : `Sent. ${app} is updating.`);
    } catch (error) {
      setNotice([...problems, messageOf(error)].join(" "));
    } finally {
      await onSent();
      if (mounted.current) {
        await load();
        setBusy(false);
      }
    }
  };

  /** For what isn't on a dish, such as new opening hours, or an app that lost its menu. */
  const sendAll = async () => {
    setBusy(true);
    setNotice("");
    try {
      const { preview, changes: found } = await readAppMenu();
      if (found.length) throw new Error("The menu changed meanwhile. Check it and send again.");
      await call("menu-sync", {
        connectionId,
        confirmedMenuHash: preview.menuHash,
        allowDestructive: preview.destructive,
      });
      setNotice(`Sent. ${app} is updating.`);
    } catch (error) {
      setNotice(messageOf(error));
    } finally {
      await onSent();
      if (mounted.current) {
        await load();
        setBusy(false);
      }
    }
  };

  /** Returns what went wrong, or nothing once every store has it. */
  const sendStock = async (row: Row, edit: Edit) => {
    const stores = targets(Boolean(edit.everyStore), row.kind);
    if (!stores.length) return `${app} can't be told from here.`;
    const connectionIds = stores.map((store) => store.id);
    const until = edit.soldOut ? (edit.until ?? "MANUAL") : "MANUAL";
    // The same press sent again keeps its key and its clock, so nothing is done twice.
    const attempt = manualAttempt(attempts.current[row.id], [
      connectionIds,
      row.id,
      edit.soldOut,
      until,
      timeZone,
    ]);
    attempts.current[row.id] = attempt;
    let outcomes: AvailabilityOutcome[] | undefined;
    try {
      const restoreAt = restorationTime(until, attempt.now, timeZone);
      const response = await fetch("/api/seramet/integrations/marketplace/availability", {
        method: "POST",
        headers,
        body: JSON.stringify({
          branchId,
          internalItemId: row.dishId,
          available: !edit.soldOut,
          resourceType: row.kind,
          connectionIds,
          restoreAt,
          idempotencyKey: attempt.keys[0],
        }),
      });
      const payload = (await response.json()) as {
        outcomes?: AvailabilityOutcome[];
        message?: string;
      };
      if (Array.isArray(payload.outcomes)) outcomes = payload.outcomes;
      else if (response.status >= 400 && response.status < 500)
        return payload.message ?? "not accepted.";
    } catch {
      // Without an answer it may have arrived; sending again is safe.
    }
    const result = describeAvailability(stores, outcomes);
    if (result.retry) return outcomes ? result.details : "no answer. Send it again.";
    delete attempts.current[row.id];
    return undefined;
  };

  const status = (row: Row) => {
    const text = !row.sold
      ? "Off"
      : row.soldOut
        ? "Sold out"
        : row.update === "FAILED"
          ? "Not updated"
          : row.update === "SENDING"
            ? "Sending"
            : "On";
    return (
      <Status
        className={
          text === "On"
            ? "bg-success-soft text-success"
            : text === "Sold out" || text === "Not updated"
              ? "bg-warning-soft text-warning"
              : undefined
        }
      >
        {text}
      </Status>
    );
  };
  const words = (row: Row) =>
    [
      row.kind === "ITEM" && formatMoney(row.price, currency),
      row.sold && row.soldOut && "sold out",
      row.update === "FAILED" ? "not updated" : row.update === "SENDING" && "sending",
      row.waiting && "not sent",
    ]
      .filter(Boolean)
      .join(" · ");
  const toggle = (row: Row) =>
    row.kind === "ITEM" ? (
      <Toggle
        label={`Sell ${row.name}`}
        on={row.sold}
        disabled={!soldEditable || busy}
        onChange={(sold) => change(row, { sold })}
      />
    ) : (
      <Toggle
        label={`Sell ${row.name}`}
        on={!row.soldOut}
        disabled={!stockEditable(row) || busy}
        onChange={(on) => changeStock(row, !on)}
      />
    );

  return (
    <div className="grid gap-3">
      <div className="flex min-w-0 items-center gap-2">
        <RecordSearch label="food" placeholder="Search food" value={search} onChange={setSearch} />
        {categories.length > 1 && (
          <select
            aria-label="Category"
            value={category}
            onChange={(event) => {
              setCategory(event.target.value);
              setTicked([]);
            }}
            className="h-11 w-36 min-w-0 rounded-md border border-border bg-card px-2 text-[13px] font-semibold md:h-9 md:w-48"
          >
            <option value="">All food</option>
            {categories.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        )}
      </div>
      <ViewChips
        label="Which dishes"
        views={views.filter(
          ({ key }) =>
            (key !== "EXTRAS" || extras.length > 0) && (key !== "WAITING" || waitingCount > 0),
        )}
        value={view}
        onChange={(next) => {
          setView(next);
          setTicked([]);
        }}
      />
      {canEdit && group.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <span className="font-semibold">
            {group.length} {group.length === 1 ? "dish" : "dishes"}
          </span>
          <Btn disabled={busy} onClick={() => group.forEach((row) => change(row, { sold: true }))}>
            On
          </Btn>
          <Btn disabled={busy} onClick={() => group.forEach((row) => change(row, { sold: false }))}>
            Off
          </Btn>
          {can.stock && (
            <>
              <Btn
                disabled={busy}
                onClick={() => group.filter(stockEditable).forEach((row) => changeStock(row, true))}
              >
                Sold out
              </Btn>
              <Btn
                disabled={busy}
                onClick={() =>
                  group.filter(stockEditable).forEach((row) => changeStock(row, false))
                }
              >
                Back in stock
              </Btn>
            </>
          )}
        </div>
      )}
      {(notice || problem) && (
        <div role="status" className="flex flex-wrap items-center gap-3 text-[13px] font-medium">
          <span>{[notice, problem !== notice && problem].filter(Boolean).join(" ")}</span>
          {problem && (
            <Btn disabled={busy} onClick={() => void load()}>
              Try again
            </Btn>
          )}
        </div>
      )}
      <RecordList
        label="Dishes"
        one="dish"
        rows={shown}
        name={(row) => row.name}
        openId={openId}
        onOpen={setOpenId}
        {...(canEdit && view !== "EXTRAS" && view !== "WAITING"
          ? { selected: ticked, onSelect: setTicked }
          : {})}
        columns={[
          {
            label: "Price",
            right: true,
            cell: (row) => (row.kind === "ITEM" ? formatMoney(row.price, currency) : ""),
          },
          {
            label: "Status",
            cell: (row) => (
              <span className="inline-flex flex-wrap items-center gap-2">
                {status(row)}
                {row.waiting && <span className="text-[12px] text-muted-foreground">Not sent</span>}
              </span>
            ),
          },
        ]}
        trailing={(row) => <span className="flex justify-end">{toggle(row)}</span>}
        phone={(row) => ({ title: row.name, sub: words(row), amount: "", status: null })}
        phoneExtra={(row) => <span className="pr-3">{toggle(row)}</span>}
        heading={(row) => ({ title: row.name, description: row.category })}
        emptyText={dishes?.length ? "No dishes here." : "No dishes on the branch menu yet."}
        loading={dishes ? false : failed ? "failed" : true}
        details={(row) =>
          row.backAt ? (
            <p className="text-[13px] text-muted-foreground">
              Back{" "}
              {new Date(row.backAt).toLocaleString([], {
                weekday: "short",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23",
                timeZone,
              })}
            </p>
          ) : null
        }
        actions={(row) => (
          <DishForm
            key={`${row.id}:${row.sold}:${row.soldOut}:${row.price}`}
            row={row}
            currency={currency}
            until={edits[row.id]?.until ?? config.defaultUnavailableDuration}
            everyStore={edits[row.id]?.everyStore ?? false}
            offerEveryStore={storeCount > 1}
            canSell={soldEditable && row.kind === "ITEM" && !busy}
            canStock={stockEditable(row) && !busy}
            canPrice={can.prices && row.linked && row.kind === "ITEM" && !busy}
            onSave={(patch) => {
              change(row, patch);
              setOpenId("");
            }}
          />
        )}
      />
      {canEdit && provider && !can.menu && (
        <p className="text-[13px] text-muted-foreground">Add or remove dishes in {app} too.</p>
      )}
      {canEdit && waitingCount > 0 && (
        <div className="pointer-events-none fixed inset-x-0 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-30 flex justify-center px-4 lg:bottom-6">
          <Btn
            variant="primary"
            className="pointer-events-auto h-12 w-full text-[15px] shadow-lg sm:w-auto sm:px-8"
            disabled={busy || (!appMenu && !Object.keys(edits).length)}
            onClick={() => void send()}
          >
            {busy
              ? "Sending"
              : `Send ${waitingCount} ${waitingCount === 1 ? "change" : "changes"} to ${app}`}
          </Btn>
        </div>
      )}
      {/* Room for the button, so it never hides the last dish. */}
      {canEdit && waitingCount > 0 && <div aria-hidden className="h-14" />}
      {can.menu && appMenu && waitingCount === 0 && sending === 0 && (
        <Btn
          variant="ghost"
          className="justify-self-center"
          disabled={busy}
          onClick={() => void sendAll()}
        >
          Send the whole menu again
        </Btn>
      )}
      {waitingCount === 0 && sending > 0 && (
        <p role="status" className="text-center text-[13px] text-muted-foreground">
          {app} is updating {sending} {sending === 1 ? "dish" : "dishes"}.
        </p>
      )}
    </div>
  );
}

function DishForm({
  row,
  currency,
  until: firstUntil,
  everyStore: firstEveryStore,
  offerEveryStore,
  canSell,
  canStock,
  canPrice,
  onSave,
}: {
  row: Row;
  currency: string;
  until: AvailabilityDuration;
  everyStore: boolean;
  offerEveryStore: boolean;
  canSell: boolean;
  canStock: boolean;
  canPrice: boolean;
  onSave: (patch: Edit) => void;
}) {
  const [sold, setSold] = useState(row.sold);
  const [soldOut, setSoldOut] = useState(row.soldOut);
  const [until, setUntil] = useState(firstUntil);
  const [everyStore, setEveryStore] = useState(firstEveryStore);
  const [price, setPrice] = useState(String(row.price));
  const amount = Number(price);
  const validPrice = price.trim() !== "" && Number.isFinite(amount) && amount >= 0;
  const stockChanged =
    soldOut !== row.soldOut ||
    (soldOut && (until !== firstUntil || everyStore !== firstEveryStore));
  const line = (label: string, control: React.ReactNode) => (
    <div className="flex items-center justify-between gap-3 py-1 text-[14px]">
      <span className="font-semibold">{label}</span>
      {control}
    </div>
  );
  if (!canSell && !canStock && !canPrice) return null;
  return (
    <div className="grid gap-4">
      <div className="divide-y divide-border">
        {row.kind === "ITEM" &&
          line(
            "Sold in this store",
            <Toggle label="Sold in this store" on={sold} disabled={!canSell} onChange={setSold} />,
          )}
        {sold &&
          canStock &&
          line("Sold out", <Toggle label="Sold out" on={soldOut} onChange={setSoldOut} />)}
        {sold &&
          canStock &&
          offerEveryStore &&
          (soldOut || soldOut !== row.soldOut) &&
          line(
            "In every store",
            <Toggle label="In every store" on={everyStore} onChange={setEveryStore} />,
          )}
      </div>
      {sold && soldOut && canStock && (
        <DurationSelect label="Back on" value={until} onChange={setUntil} words={backWords} />
      )}
      {sold && canPrice && (
        <label className={filterLabelClass}>
          Price ({currency})
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step="0.01"
            value={price}
            onChange={(event) => setPrice(event.target.value)}
            className={filterFieldClass}
          />
        </label>
      )}
      <Btn
        variant="primary"
        disabled={canPrice && !validPrice}
        onClick={() =>
          onSave({
            ...(canSell ? { sold } : {}),
            ...(canStock && stockChanged ? { soldOut, until, everyStore } : {}),
            ...(canPrice ? { price: amount } : {}),
          })
        }
      >
        Save
      </Btn>
    </div>
  );
}

function without(edits: StoreMenuEdits, ids: string[], keys: (keyof Edit)[]): StoreMenuEdits {
  return Object.fromEntries(
    Object.entries(edits).flatMap(([id, edit]) => {
      if (!ids.includes(id)) return [[id, edit]];
      const left = { ...edit };
      for (const key of keys) delete left[key];
      return Object.keys(left).length ? [[id, left]] : [];
    }),
  );
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong. Try again.";

function names(list: string[]) {
  return list.length > 3
    ? `${list.slice(0, 3).join(", ")} and ${list.length - 3} more`
    : list.join(", ");
}

function takeOffQuestion(list: string[], app: string) {
  return `Take ${names(list)} off ${app}?`;
}
