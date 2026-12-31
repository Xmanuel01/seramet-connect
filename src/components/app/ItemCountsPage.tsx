import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AppShell } from "@/components/app/AppShell";
import { SideSheet, TotalsStrip } from "@/components/app/page-parts";
import { Btn, Panel, Status } from "@/components/app/ui";
import { useItemCounts } from "@/item-counts/use-item-counts";
import type {
  CountableItem,
  ItemCount,
  ItemCountKind,
  ItemCountMovement,
} from "@/item-counts/types";
import { wholeNumber } from "@/item-counts/types";
import { useAppContext } from "@/lib/app-context";
import { cn } from "@/lib/utils";

const wording = {
  FOOD: {
    title: "Portions",
    unit: "portions",
    add: "Add a dish",
    empty: "No dishes are counted yet",
    emptyHelp:
      "Add a dish and how many portions are ready. The till takes one off with every sale and warns everyone when few are left.",
    name: "Name of the pot or dish",
    example: "Maharagwe",
    uses: "Which menu items come from it?",
    ready: "Portions ready now",
    addLabel: "More portions ready",
    warn: "Warn when portions go below",
  },
  GOODS: {
    title: "Drinks & goods",
    unit: "in stock",
    add: "Add an item",
    empty: "No drinks or goods are counted yet",
    emptyHelp:
      "Add what you buy and sell as it is, such as sodas, water and alcohol. The till takes them off with every sale and warns everyone when few are left.",
    name: "Name",
    example: "Soda 500ml",
    uses: "Which menu items sell it?",
    ready: "In stock now",
    addLabel: "Delivered or added",
    warn: "Warn when stock goes below",
  },
} as const;

const field =
  "h-11 w-full min-w-0 rounded-md border border-border bg-background px-3 text-[16px] sm:text-[14px]";
const labelled = "grid min-w-0 gap-1 text-[13px] font-semibold";

const levelLabel = { OK: "Available", LOW: "Low", OUT: "Sold out" } as const;

/** Kitchen portions and bought goods work the same way; each has its own page. */
export function ItemCountsPage({ kind }: { kind: ItemCountKind }) {
  const words = wording[kind];
  const { isAllBranches } = useAppContext();
  const { counts, loaded, error, settings, may, store } = useItemCounts();
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [editing, setEditing] = useState<ItemCount | "new" | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const mayRecord = kind === "FOOD" ? may.recordFood : may.recordGoods;

  const mine = useMemo(() => counts.filter((count) => count.kind === kind), [counts, kind]);
  const wanted = search.trim().toLowerCase();
  const rows = mine
    .filter((count) =>
      [count.name, ...count.items.map((item) => item.name)].some((name) =>
        name.toLowerCase().includes(wanted),
      ),
    )
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const open = mine.find((count) => count.id === openId);

  if (isAllBranches || !store)
    return (
      <AppShell title={words.title}>
        <Panel className="p-6 text-[14px]">Choose one branch at the top to see its numbers.</Panel>
      </AppShell>
    );

  return (
    <AppShell
      title={words.title}
      actions={
        may.manage && (
          <>
            <Btn onClick={() => setSettingsOpen(true)}>Settings</Btn>
            <Btn variant="primary" onClick={() => setEditing("new")}>
              {words.add}
            </Btn>
          </>
        )
      }
    >
      <div className="grid gap-3">
        {mine.length > 0 && (
          <TotalsStrip
            items={[
              { label: "Available", value: mine.filter((row) => row.level === "OK").length },
              {
                label: "Low",
                value: mine.filter((row) => row.level === "LOW").length,
                warn: mine.some((row) => row.level === "LOW"),
              },
              {
                label: "Sold out",
                value: mine.filter((row) => row.level === "OUT").length,
                warn: mine.some((row) => row.level === "OUT"),
              },
            ]}
          />
        )}
        {error && (
          <p role="status" className="text-[13px] text-warning">
            {error}
          </p>
        )}
        {mine.length > 0 && (
          <input
            type="search"
            aria-label={`Search ${words.title.toLowerCase()}`}
            placeholder="Search by name"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className={cn(field, "max-w-3xl bg-card")}
          />
        )}
        {!loaded ? (
          <p role="status" className="py-8 text-center text-[13px] text-muted-foreground">
            Loading…
          </p>
        ) : rows.length === 0 ? (
          <Panel className="grid max-w-3xl justify-items-center gap-3 p-8 text-center">
            <h2 className="text-[16px] font-bold">
              {mine.length ? "Nothing matches this search" : words.empty}
            </h2>
            {!mine.length && (
              <p className="max-w-md text-[13px] text-muted-foreground">
                {may.manage ? words.emptyHelp : "A manager chooses what is counted here."}
              </p>
            )}
          </Panel>
        ) : (
          <ul
            aria-label={words.title}
            className="max-w-3xl divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-card"
          >
            {rows.map((count) => (
              <li key={count.id}>
                <button
                  type="button"
                  onClick={() => setOpenId(count.id)}
                  className="flex min-h-16 w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-secondary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-[15px] font-bold [overflow-wrap:anywhere]">
                      {count.name}
                    </span>
                    {(count.items.length > 1 || count.items[0]?.name !== count.name) && (
                      <span className="block text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
                        {count.items.map((item) => item.name).join(", ")}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-right">
                    <span
                      className={cn(
                        "num block text-[20px] font-extrabold leading-tight",
                        count.level === "OUT" && "text-danger",
                        count.level === "LOW" && "text-warning",
                      )}
                    >
                      {Math.max(0, count.quantity)}
                    </span>
                    {count.level !== "OK" && <Status>{levelLabel[count.level]}</Status>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <SideSheet
        open={Boolean(open) && !editing}
        onOpenChange={(next) => !next && setOpenId(null)}
        title={open?.name ?? ""}
        {...(open ? { description: `${Math.max(0, open.quantity)} ${words.unit}` } : {})}
      >
        {open && (
          <CountDetails
            key={open.id}
            count={open}
            kind={kind}
            mayRecord={mayRecord}
            onEdit={may.manage ? () => setEditing(open) : undefined}
          />
        )}
      </SideSheet>
      <SideSheet
        open={editing !== null}
        onOpenChange={(next) => !next && setEditing(null)}
        title={editing === "new" ? words.add : `Change ${editing?.name ?? ""}`}
      >
        {editing && (
          <CountEditor
            kind={kind}
            count={editing === "new" ? undefined : editing}
            branchWarning={kind === "FOOD" ? settings.foodLowBelow : settings.goodsLowBelow}
            onDone={(removed) => {
              setEditing(null);
              if (removed) setOpenId(null);
            }}
          />
        )}
      </SideSheet>
      <SideSheet open={settingsOpen} onOpenChange={setSettingsOpen} title="Low stock settings">
        {settingsOpen && <CountSettings onDone={() => setSettingsOpen(false)} />}
      </SideSheet>
    </AppShell>
  );
}

const rank = (count: ItemCount) => ({ OUT: 0, LOW: 1, OK: 2 })[count.level];

/** One send at a time, with the server's own message when it is refused. */
function useSaving() {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed: boolean } | null>(null);
  const run = async (work: () => Promise<void>, done?: string) => {
    if (busy) return false;
    setBusy(true);
    setNotice(null);
    try {
      await work();
      if (done) setNotice({ text: done, failed: false });
      return true;
    } catch (error) {
      setNotice({
        text:
          error instanceof Error && error.name !== "TimeoutError"
            ? error.message
            : "No answer yet. Check the number before sending it again.",
        failed: true,
      });
      return false;
    } finally {
      setBusy(false);
    }
  };
  const message = notice && (
    <p
      role={notice.failed ? "alert" : "status"}
      className={cn("text-[13px] font-medium", notice.failed ? "text-danger" : "text-success")}
    >
      {notice.text}
    </p>
  );
  return { busy, run, message };
}

const modes = [
  { key: "ADD", label: "Add" },
  { key: "SET", label: "Count again" },
  { key: "REMOVE", label: "Take off" },
] as const;

function CountDetails({
  count,
  kind,
  mayRecord,
  onEdit,
}: {
  count: ItemCount;
  kind: ItemCountKind;
  mayRecord: boolean;
  onEdit?: (() => void) | undefined;
}) {
  const words = wording[kind];
  const { store } = useItemCounts();
  const { busy, run, message } = useSaving();
  const [mode, setMode] = useState<(typeof modes)[number]["key"]>("ADD");
  const [typed, setTyped] = useState("");
  const [note, setNote] = useState("");
  // Kept until the server has answered, so pressing Save again after no answer adds once.
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [history, setHistory] = useState<ItemCountMovement[] | null>(null);
  const [historyFailed, setHistoryFailed] = useState(false);
  const loadHistory = () => {
    setHistoryFailed(false);
    void store
      ?.request<{ movements: ItemCountMovement[] }>(`/${encodeURIComponent(count.id)}/history`)
      .then(({ movements }) => setHistory(movements))
      .catch(() => setHistoryFailed(true));
  };
  const quantity = wholeNumber(typed);
  const ready =
    quantity !== undefined &&
    (mode === "SET" || quantity > 0) &&
    (mode !== "REMOVE" || note.trim().length > 0);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || !store) return;
    const saved = await run(
      () =>
        store.change("/record", {
          countId: count.id,
          mode,
          quantity,
          ...(note.trim() ? { note: note.trim() } : {}),
          idempotencyKey: key,
        }),
      "Saved.",
    );
    if (!saved) return;
    setTyped("");
    setNote("");
    setKey(crypto.randomUUID());
    setHistory(null);
  };
  const change =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setKey(crypto.randomUUID());
    };

  return (
    <div className="grid gap-5">
      {mayRecord ? (
        <form onSubmit={(event) => void save(event)} className="grid gap-3">
          <div
            role="group"
            aria-label="What happened"
            className="grid grid-cols-3 gap-1 rounded-xl bg-secondary p-1"
          >
            {modes.map((option) => (
              <button
                key={option.key}
                type="button"
                aria-pressed={mode === option.key}
                onClick={() => change(setMode)(option.key)}
                className={cn(
                  "min-h-11 rounded-lg px-1 text-[13px] font-semibold",
                  mode === option.key ? "bg-card shadow-sm" : "text-muted-foreground",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
          <label className={labelled}>
            {mode === "ADD"
              ? words.addLabel
              : mode === "SET"
                ? "How many are there now?"
                : "How many to take off?"}
            <input
              inputMode="numeric"
              autoComplete="off"
              value={typed}
              onChange={(event) => change(setTyped)(event.target.value)}
              className={cn(field, "num text-[18px] font-bold")}
            />
          </label>
          {mode === "REMOVE" && (
            <label className={labelled}>
              Why?
              <input
                maxLength={200}
                placeholder="Spoiled, staff meal"
                value={note}
                onChange={(event) => change(setNote)(event.target.value)}
                className={field}
              />
            </label>
          )}
          <Btn type="submit" variant="primary" disabled={!ready || busy}>
            {busy ? "Saving…" : "Save"}
          </Btn>
          {message}
        </form>
      ) : (
        <p className="text-[13px] text-muted-foreground">
          Your role can see this number but not change it.
        </p>
      )}
      <dl className="grid gap-2 text-[13px]">
        <div className="flex justify-between gap-3">
          <dt className="text-muted-foreground">Warns below</dt>
          <dd className="num font-semibold">{count.warnBelow}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="shrink-0 text-muted-foreground">Sold as</dt>
          <dd className="text-right font-semibold [overflow-wrap:anywhere]">
            {count.items
              .map((item) =>
                item.unitsPerSale > 1 ? `${item.name} (takes ${item.unitsPerSale})` : item.name,
              )
              .join(", ")}
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-2">
        {onEdit && <Btn onClick={onEdit}>Change this item</Btn>}
        {history === null && <Btn onClick={loadHistory}>Show history</Btn>}
      </div>
      {historyFailed && (
        <p role="alert" className="text-[13px] text-danger">
          The history couldn't be loaded. Try again.
        </p>
      )}
      {history && (
        <ul aria-label="History" className="divide-y divide-border text-[13px]">
          {history.length === 0 && (
            <li className="py-3 text-muted-foreground">Nothing recorded yet.</li>
          )}
          {history.map((movement) => (
            <li key={movement.id} className="flex items-baseline justify-between gap-3 py-2">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-semibold">{movementLabel(movement)}</span>
                <span className="block text-[12px] text-muted-foreground">
                  {new Date(movement.createdAt).toLocaleString(undefined, {
                    day: "numeric",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}{" "}
                  · {movement.actorName}
                </span>
              </span>
              <span className="num shrink-0 text-right font-bold">
                {movement.change > 0 ? "+" : ""}
                {movement.change}
                <span className="block text-[12px] font-normal text-muted-foreground">
                  {movement.after} left
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function movementLabel(movement: ItemCountMovement) {
  switch (movement.reason) {
    case "ADDED":
      return "Added";
    case "COUNTED":
      return "Counted";
    case "REMOVED":
      return `Taken off: ${movement.note ?? "no reason given"}`;
    case "SALE":
      return `Sold on ${movement.orderId}`;
    case "SALE_RETURNED":
      return `Cancelled on ${movement.orderId}`;
  }
}

function CountEditor({
  kind,
  count,
  branchWarning,
  onDone,
}: {
  kind: ItemCountKind;
  count: ItemCount | undefined;
  branchWarning: number;
  onDone: (removed: boolean) => void;
}) {
  const words = wording[kind];
  const { store, counts } = useItemCounts();
  const { busy, run, message } = useSaving();
  const [menu, setMenu] = useState<CountableItem[] | null>(null);
  const [menuFailed, setMenuFailed] = useState(false);
  const [name, setName] = useState(count?.name ?? "");
  const [search, setSearch] = useState("");
  const [everything, setEverything] = useState(false);
  const [quantity, setQuantity] = useState("");
  const [warn, setWarn] = useState(
    count?.lowBelow === null || !count ? "" : String(count.lowBelow),
  );
  const [chosen, setChosen] = useState(
    () => new Map(count?.items.map((item) => [item.menuItemId, String(item.unitsPerSale)])),
  );
  const [confirming, setConfirming] = useState(false);
  const load = useCallback(() => {
    setMenuFailed(false);
    void store
      ?.request<{ items: CountableItem[] }>("/menu")
      .then(({ items }) => setMenu(items))
      .catch(() => setMenuFailed(true));
  }, [store]);
  useEffect(load, [load]);

  const usedBy = new Map(
    counts
      .filter((other) => other.id !== count?.id)
      .flatMap((other) => other.items.map((item) => [item.menuItemId, other.name] as const)),
  );
  const wanted = search.trim().toLowerCase();
  const shown = (menu ?? []).filter(
    (item) =>
      chosen.has(item.id) ||
      ((everything || item.fromKitchen === (kind === "FOOD")) &&
        (!wanted || `${item.name} ${item.category}`.toLowerCase().includes(wanted))),
  );
  const units = [...chosen].map(([menuItemId, typed]) => ({
    menuItemId,
    unitsPerSale: wholeNumber(typed) ?? 0,
  }));
  const warnBelow = warn.trim() ? wholeNumber(warn) : null;
  const ready =
    name.trim().length > 0 &&
    units.length > 0 &&
    units.every((item) => item.unitsPerSale >= 1) &&
    warnBelow !== undefined &&
    (count !== undefined || wholeNumber(quantity) !== undefined);

  const toggle = (item: CountableItem) =>
    setChosen((current) => {
      const next = new Map(current);
      if (next.has(item.id)) next.delete(item.id);
      else next.set(item.id, "1");
      if (!current.size && !name.trim()) setName(item.name);
      return next;
    });

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || !store) return;
    const saved = await run(() =>
      store.change("/save", {
        kind,
        name: name.trim(),
        lowBelow: warnBelow,
        items: units,
        ...(count
          ? { id: count.id, expectedVersion: count.version }
          : { quantity: wholeNumber(quantity) }),
      }),
    );
    if (saved) onDone(false);
  };

  return (
    <form onSubmit={(event) => void save(event)} className="grid gap-4">
      <fieldset className="grid min-w-0 gap-2">
        <legend className="mb-1 text-[13px] font-semibold">{words.uses}</legend>
        <p className="text-[12px] text-muted-foreground">
          Choose more than one if they share the same {kind === "FOOD" ? "pot" : "stock"}.
        </p>
        <input
          type="search"
          aria-label="Search the menu"
          placeholder="Search the menu"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className={field}
        />
        <div className="max-h-60 divide-y divide-border overflow-y-auto rounded-lg border border-border">
          {menuFailed ? (
            <p className="p-3 text-[13px]">
              The menu couldn't be loaded.{" "}
              <button type="button" className="font-semibold underline" onClick={load}>
                Try again
              </button>
            </p>
          ) : !menu ? (
            <p className="p-3 text-[13px] text-muted-foreground">Loading the menu…</p>
          ) : (
            shown.slice(0, 100).map((item) => (
              <div key={item.id} className="flex min-h-12 items-center gap-3 px-3 py-1.5">
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-[14px]">
                  <input
                    type="checkbox"
                    checked={chosen.has(item.id)}
                    onChange={() => toggle(item)}
                    className="h-5 w-5 shrink-0 accent-primary"
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {item.name}
                    {usedBy.has(item.id) && (
                      <span className="block text-[12px] text-muted-foreground">
                        Also takes from {usedBy.get(item.id)}
                      </span>
                    )}
                  </span>
                </label>
                {chosen.has(item.id) && (
                  <label className="flex shrink-0 items-center gap-2 text-[12px] text-muted-foreground">
                    Takes
                    <input
                      inputMode="numeric"
                      aria-label={`How many one ${item.name} takes`}
                      value={chosen.get(item.id)}
                      onChange={(event) =>
                        setChosen((current) => new Map(current).set(item.id, event.target.value))
                      }
                      className="num h-9 w-14 rounded-md border border-border bg-background px-2 text-[14px] font-semibold text-foreground"
                    />
                  </label>
                )}
              </div>
            ))
          )}
          {menu && shown.length === 0 && (
            <p className="p-3 text-[13px] text-muted-foreground">Nothing matches.</p>
          )}
        </div>
        <label className="flex min-h-9 items-center gap-2 text-[13px]">
          <input
            type="checkbox"
            checked={everything}
            onChange={(event) => setEverything(event.target.checked)}
            className="h-4 w-4 accent-primary"
          />
          Show the whole menu, not only {kind === "FOOD" ? "kitchen" : "bar"} items
        </label>
      </fieldset>
      <label className={labelled}>
        {words.name}
        <input
          maxLength={120}
          placeholder={words.example}
          value={name}
          onChange={(event) => setName(event.target.value)}
          className={field}
        />
      </label>
      {!count && (
        <label className={labelled}>
          {words.ready}
          <input
            inputMode="numeric"
            autoComplete="off"
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
            className={cn(field, "num")}
          />
        </label>
      )}
      <label className={labelled}>
        {words.warn}
        <input
          inputMode="numeric"
          autoComplete="off"
          placeholder={`${branchWarning}, as in Settings`}
          value={warn}
          onChange={(event) => setWarn(event.target.value)}
          className={cn(field, "num")}
        />
      </label>
      {message}
      <Btn type="submit" variant="primary" disabled={!ready || busy}>
        {busy ? "Saving…" : "Save"}
      </Btn>
      {count &&
        (confirming ? (
          <div className="grid gap-2 rounded-lg border border-border p-3 text-[13px]">
            <p>
              Stop counting {count.name}? The till will sell it without a limit. Its history is
              kept.
            </p>
            <div className="flex gap-2">
              <Btn
                disabled={busy}
                onClick={() =>
                  void run(() => store!.change("/remove", { id: count.id })).then(
                    (removed) => removed && onDone(true),
                  )
                }
              >
                Stop counting
              </Btn>
              <Btn onClick={() => setConfirming(false)}>Keep it</Btn>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            className="min-h-11 text-[13px] font-semibold text-danger underline-offset-2 hover:underline"
          >
            Stop counting this
          </button>
        ))}
    </form>
  );
}

function CountSettings({ onDone }: { onDone: () => void }) {
  const { settings, store } = useItemCounts();
  const { busy, run, message } = useSaving();
  const [food, setFood] = useState(String(settings.foodLowBelow));
  const [goods, setGoods] = useState(String(settings.goodsLowBelow));
  const [stop, setStop] = useState(settings.stopAtZero);
  const foodLowBelow = wholeNumber(food);
  const goodsLowBelow = wholeNumber(goods);
  const ready = foodLowBelow !== undefined && goodsLowBelow !== undefined;
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || !store) return;
        void run(() =>
          store.change("/settings", { foodLowBelow, goodsLowBelow, stopAtZero: stop }),
        ).then((saved) => saved && onDone());
      }}
    >
      <label className={labelled}>
        Warn when portions go below
        <input
          inputMode="numeric"
          value={food}
          onChange={(event) => setFood(event.target.value)}
          className={cn(field, "num")}
        />
      </label>
      <label className={labelled}>
        Warn when drinks and goods go below
        <input
          inputMode="numeric"
          value={goods}
          onChange={(event) => setGoods(event.target.value)}
          className={cn(field, "num")}
        />
      </label>
      <label className="flex min-h-11 items-center gap-3 rounded-lg border border-border px-3 text-[14px] font-medium">
        <input
          type="checkbox"
          checked={stop}
          onChange={(event) => setStop(event.target.checked)}
          className="h-5 w-5 shrink-0 accent-primary"
        />
        Stop selling an item when none are left
      </label>
      <p className="text-[12px] text-muted-foreground">
        For the whole branch. You can set a different warning number on any item.
      </p>
      {message}
      <Btn type="submit" variant="primary" disabled={!ready || busy}>
        {busy ? "Saving…" : "Save"}
      </Btn>
    </form>
  );
}
