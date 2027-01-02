import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { useReasonPrompt } from "@/components/app/ReasonDialog";
import { TotalsStrip } from "@/components/app/page-parts";
import { RecordFacts, RecordList } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import {
  BranchField,
  Field,
  FormDialog,
  PageNote,
  fieldClass,
  useAction,
  useBranchNames,
} from "@/inventory/inventory-ui";
import { codeFrom, storeTypes, storeTypeWords, type StoreType } from "@/inventory/inventory-words";
import { useInventoryControlCentre } from "@/inventory/use-inventory-control-centre";
import { useAppContext } from "@/lib/app-context";
import { formatMoney, toMajor } from "@/lib/currency";
import { permissions } from "@/platform/permissions";

export const Route = createFileRoute("/warehouses")({
  head: () => ({
    meta: [{ title: "Stores - Seramet" }, { name: "description", content: "Where stock is kept." }],
  }),
  component: Stores,
});

function Stores() {
  const { hasPermission, isAllBranches } = useAppContext();
  const branchName = useBranchNames();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const control = useInventoryControlCentre(authoritative);
  useQuietRefresh(control.refresh, authoritative, { eachMinute: false });
  const action = useAction();
  const [openId, setOpenId] = useState("");
  const [adding, setAdding] = useState(false);
  const [askReason, reasonDialog] = useReasonPrompt();
  const mayChange = authoritative && hasPermission(permissions.inventoryAdjust);

  const rows = control.data
    .flatMap((branch) => branch.warehouses)
    .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  type Store = (typeof rows)[number];
  const open = rows.filter((row) => Number(row.active) === 1);
  const valueMinor = rows.reduce((sum, row) => sum + Number(row.stock_value_minor ?? 0), 0);
  const worth = (row: Store) => formatMoney(toMajor(Number(row.stock_value_minor ?? 0)));
  const items = (row: Store) => Number(row.stocked_item_count ?? 0);
  const closed = (row: Store) => (Number(row.active) === 1 ? null : <Status>Closed</Status>);
  const loading = control.data.length ? false : control.status === "error" ? "failed" : true;

  const close = async (row: Store) => {
    const reason = await askReason({
      title: `Close ${row.name}?`,
      description: "You can't open it again. It has to be empty first.",
      confirmLabel: "Close store",
      destructive: true,
    });
    if (!reason) return;
    await action.run(
      () =>
        control.command(`/api/seramet/inventory/warehouses/${encodeURIComponent(row.id)}/archive`, {
          reason,
        }),
      `${row.name} closed.`,
    );
  };

  return (
    <AppShell title="Stores">
      {reasonDialog}
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            { label: "Stores", value: open.length },
            {
              label: "Items",
              value: new Set(
                control.data.flatMap((branch) =>
                  branch.items.filter((item) => item.quantity_minor > 0).map((item) => item.id),
                ),
              ).size,
            },
            { label: "Worth", value: formatMoney(toMajor(valueMinor)) },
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
              setAdding(true);
            }}
          >
            New store
          </Btn>
        )}
        <PageNote>{action.notice || action.problem || control.error}</PageNote>
        <RecordList
          label="Stores"
          one="store"
          rows={rows}
          name={(row) => row.name}
          openId={openId}
          onOpen={(id) => {
            action.clear();
            setOpenId(id);
          }}
          columns={[
            { label: "Type", cell: (row) => storeTypeWords(row.location_type) },
            ...(isAllBranches
              ? [{ label: "Branch", cell: (row: Store) => branchName(row.branch_id) }]
              : []),
            { label: "Items", right: true, cell: items },
            { label: "Worth", right: true, cell: worth },
            ...(open.length < rows.length ? [{ label: "Status", cell: closed }] : []),
          ]}
          phone={(row) => ({
            title: row.name,
            sub: [
              storeTypeWords(row.location_type),
              `${items(row)} ${items(row) === 1 ? "item" : "items"}`,
              isAllBranches && branchName(row.branch_id),
            ]
              .filter(Boolean)
              .join(" · "),
            amount: worth(row),
            status: closed(row),
          })}
          heading={(row) => ({
            title: row.name,
            description: isAllBranches ? branchName(row.branch_id) : "",
          })}
          emptyText="No stores yet."
          loading={loading}
          notice={action.notice || action.problem}
          details={(row) => (
            <RecordFacts
              facts={[
                ["Type", storeTypeWords(row.location_type)],
                ["Items", String(items(row))],
                ["Worth", worth(row)],
                ["Code", row.code],
              ]}
            />
          )}
          actions={(row) =>
            mayChange && Number(row.active) === 1 ? (
              <Btn variant="danger" disabled={action.busy} onClick={() => void close(row)}>
                Close store
              </Btn>
            ) : null
          }
        />
      </div>
      {adding && (
        <StoreForm
          branchIds={control.data.map((branch) => branch.branchId)}
          busy={action.busy}
          problem={action.problem}
          onClose={() => setAdding(false)}
          onSave={async (body) => {
            const saved = await action.run(
              () => control.command("/api/seramet/inventory/warehouses", body),
              `${body.name} saved.`,
            );
            if (saved) setAdding(false);
          }}
        />
      )}
    </AppShell>
  );
}

function StoreForm({
  branchIds,
  busy,
  problem,
  onClose,
  onSave,
}: {
  branchIds: string[];
  busy: boolean;
  problem: string;
  onClose: () => void;
  onSave: (body: {
    branchId: string;
    name: string;
    code: string;
    locationType: StoreType;
  }) => Promise<void>;
}) {
  const [branchId, setBranchId] = useState(branchIds[0] ?? "");
  const [name, setName] = useState("");
  const [typedCode, setTypedCode] = useState<string | null>(null);
  const [locationType, setLocationType] = useState<StoreType>("MAIN");
  const code = typedCode ?? codeFrom(name);
  return (
    <FormDialog
      title="New store"
      submit="Save"
      busy={busy}
      problem={problem}
      ready={Boolean(branchId && name.trim() && code.trim())}
      onClose={onClose}
      onSubmit={() => void onSave({ branchId, name: name.trim(), code: code.trim(), locationType })}
    >
      <BranchField branchIds={branchIds} value={branchId} onChange={setBranchId} />
      <Field label="Name">
        <input
          autoFocus
          maxLength={160}
          className={fieldClass}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Type">
          <select
            className={fieldClass}
            value={locationType}
            onChange={(event) => setLocationType(event.target.value as StoreType)}
          >
            {storeTypes.map((type) => (
              <option key={type.value} value={type.value}>
                {type.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Code">
          <input
            maxLength={40}
            className={fieldClass}
            value={code}
            onChange={(event) => setTypedCode(event.target.value.toUpperCase())}
          />
        </Field>
      </div>
    </FormDialog>
  );
}
