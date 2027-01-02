import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip } from "@/components/app/page-parts";
import { RecordFacts, RecordList } from "@/components/app/RecordList";
import { buttonClass } from "@/components/app/button-class";
import { Btn } from "@/components/app/ui";
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { Field, FormDialog, PageNote, fieldClass, useAction } from "@/inventory/inventory-ui";
import { codeFrom } from "@/inventory/inventory-words";
import { useInventoryControlCentre } from "@/inventory/use-inventory-control-centre";
import { useAppContext } from "@/lib/app-context";
import { formatMoney, toMajor } from "@/lib/currency";
import { permissions } from "@/platform/permissions";

type CategoryRow = {
  id: string;
  code: string;
  name: string;
  description: string;
  items: number;
  valueMinor: number;
  low: number;
};

export const Route = createFileRoute("/categories")({
  head: () => ({
    meta: [
      { title: "Categories - Seramet" },
      { name: "description", content: "Groups for your stock items." },
    ],
  }),
  component: Categories,
});

function Categories() {
  const { hasPermission, isAllBranches } = useAppContext();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const control = useInventoryControlCentre(authoritative);
  useQuietRefresh(control.refresh, authoritative, { eachMinute: false });
  const action = useAction();
  const [openId, setOpenId] = useState("");
  const [editing, setEditing] = useState<CategoryRow | "new" | null>(null);
  const [closing, setClosing] = useState<CategoryRow | null>(null);
  const mayChange = authoritative && hasPermission(permissions.inventoryAdjust);

  const rows = useMemo(() => {
    const byId = new Map<string, CategoryRow>();
    for (const category of control.data.flatMap((branch) => branch.categories)) {
      const row = byId.get(category.id) ?? {
        id: category.id,
        code: category.code,
        name: category.name,
        description: category.description ?? "",
        items: 0,
        valueMinor: 0,
        low: 0,
      };
      // An item in two branches counts in each, as its stock does.
      row.items += Number(category.item_count ?? 0);
      row.valueMinor += Number(category.stock_value_minor ?? 0);
      byId.set(category.id, row);
    }
    for (const item of control.data.flatMap((branch) => branch.items)) {
      const row = item.category_id ? byId.get(item.category_id) : undefined;
      // Low and out together, each item once.
      if (row && (item.quantity_minor <= 0 || isLow(item))) row.low += 1;
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [control.data]);
  const noCategory = new Set(
    control.data.flatMap((branch) =>
      branch.items.filter((item) => !item.category_name).map((item) => item.id),
    ),
  ).size;

  const itemsWords = (row: CategoryRow) => `${row.items} ${row.items === 1 ? "item" : "items"}`;
  const worth = (row: CategoryRow) => formatMoney(toMajor(row.valueMinor));
  const loading = control.data.length ? false : control.status === "error" ? "failed" : true;

  return (
    <AppShell title="Categories">
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            { label: "Categories", value: rows.length },
            {
              label: "Worth",
              value: formatMoney(toMajor(rows.reduce((sum, row) => sum + row.valueMinor, 0))),
            },
            {
              label: "Low or out",
              value: rows.reduce((sum, row) => sum + row.low, 0),
              warn: rows.some((row) => row.low > 0),
            },
          ]}
          loading={loading}
        />
        {mayChange && (
          <Btn
            variant="primary"
            className="sm:justify-self-start"
            disabled={control.status !== "ready"}
            onClick={() => {
              action.clear();
              setEditing("new");
            }}
          >
            New category
          </Btn>
        )}
        <PageNote>{action.notice || action.problem || control.error}</PageNote>
        <RecordList
          label="Categories"
          one="category"
          rows={rows}
          name={(row) => row.name}
          openId={openId}
          onOpen={(id) => {
            action.clear();
            setOpenId(id);
          }}
          columns={[
            { label: "Items", right: true, cell: (row) => row.items },
            { label: "Low or out", right: true, cell: (row) => row.low || "" },
            { label: "Worth", right: true, cell: worth },
          ]}
          phone={(row) => ({
            title: row.name,
            sub: [itemsWords(row), row.low > 0 && `${row.low} low`].filter(Boolean).join(" · "),
            amount: worth(row),
            status: null,
          })}
          heading={(row) => ({ title: row.name, description: row.description })}
          emptyText="No categories yet."
          loading={loading}
          notice={action.notice || action.problem}
          sheetHidden={Boolean(editing || closing)}
          details={(row) => (
            <RecordFacts
              facts={[
                ["Items", String(row.items)],
                ["Low or out", row.low ? String(row.low) : undefined],
                ["Worth", worth(row)],
                ["Code for imports", row.code],
              ]}
            />
          )}
          actions={(row) => (
            <div className="grid gap-2">
              {mayChange && (
                <Btn
                  variant="primary"
                  disabled={action.busy}
                  onClick={() => {
                    action.clear();
                    setEditing(row);
                  }}
                >
                  Edit
                </Btn>
              )}
              <Link
                to="/inventory-items"
                search={{ view: "items", category: row.id }}
                className={buttonClass()}
              >
                See its items
              </Link>
              {mayChange && (
                <Btn
                  variant="danger"
                  disabled={action.busy}
                  onClick={() => {
                    action.clear();
                    setClosing(row);
                  }}
                >
                  Close category
                </Btn>
              )}
            </div>
          )}
        />
        {noCategory > 0 && (
          <Link
            to="/inventory-items"
            search={{ view: "items", category: "none" }}
            className="min-h-11 content-center text-[13px] font-semibold text-primary underline-offset-2 hover:underline"
          >
            {noCategory === 1 ? "1 item has no category" : `${noCategory} items have no category`}
            {isAllBranches ? " in all branches" : ""}
          </Link>
        )}
      </div>
      {editing && (
        <CategoryForm
          category={editing === "new" ? null : editing}
          busy={action.busy}
          problem={action.problem}
          onClose={() => setEditing(null)}
          onSave={async ({ code, ...words }) => {
            const saved = await action.run(
              () =>
                editing === "new"
                  ? control.command("/api/seramet/inventory/categories", { code, ...words })
                  : control.command(
                      `/api/seramet/inventory/categories/${encodeURIComponent(editing.id)}`,
                      words,
                    ),
              `${words.name} saved.`,
            );
            if (saved) setEditing(null);
          }}
        />
      )}
      {closing && (
        <FormDialog
          title={`Close ${closing.name}?`}
          submit="Close category"
          busy={action.busy}
          problem={action.problem}
          ready
          onClose={() => setClosing(null)}
          onSubmit={() =>
            void action
              .run(
                () =>
                  control.command(
                    `/api/seramet/inventory/categories/${encodeURIComponent(closing.id)}/close`,
                    {},
                  ),
                `${closing.name} closed.`,
              )
              .then((closed) => {
                if (!closed) return;
                setClosing(null);
                setOpenId("");
              })
          }
        >
          <p className="text-[13px]">
            It leaves the lists. To bring it back, add a category with the same name.
          </p>
        </FormDialog>
      )}
    </AppShell>
  );
}

const isLow = (item: { quantity_minor: number; reorder_point_minor: number | null }) =>
  Number(item.reorder_point_minor ?? 0) > 0 &&
  item.quantity_minor <= Number(item.reorder_point_minor);

function CategoryForm({
  category,
  busy,
  problem,
  onClose,
  onSave,
}: {
  category: CategoryRow | null;
  busy: boolean;
  problem: string;
  onClose: () => void;
  onSave: (body: { code: string; name: string; description?: string }) => Promise<void>;
}) {
  const [name, setName] = useState(category?.name ?? "");
  const [typedCode, setTypedCode] = useState<string | null>(null);
  const [description, setDescription] = useState(category?.description ?? "");
  const code = typedCode ?? codeFrom(name);
  return (
    <FormDialog
      title={category ? `Edit ${category.name}` : "New category"}
      submit="Save"
      busy={busy}
      problem={problem}
      ready={Boolean(name.trim() && (category || code.trim()))}
      onClose={onClose}
      onSubmit={() =>
        void onSave({
          code: code.trim(),
          name: name.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
        })
      }
    >
      <Field label="Name">
        <input
          autoFocus
          maxLength={160}
          className={fieldClass}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <Field label="Description (optional)">
        <input
          maxLength={1000}
          className={fieldClass}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
      </Field>
      {!category && (
        <Field label="Code for imports">
          <input
            maxLength={40}
            className={fieldClass}
            value={code}
            onChange={(event) => setTypedCode(event.target.value.toUpperCase())}
          />
        </Field>
      )}
    </FormDialog>
  );
}
