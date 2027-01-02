import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { LevelStatus, PageNote, PlainList, useBranchNames } from "@/inventory/inventory-ui";
import {
  amount,
  amountToBuy,
  movementWords,
  signedAmount,
  stockLevel,
  whenWords,
} from "@/inventory/inventory-words";
import { useInventoryControlCentre } from "@/inventory/use-inventory-control-centre";
import { useAppContext } from "@/lib/app-context";
import { formatMoney, toMajor } from "@/lib/currency";

export const Route = createFileRoute("/inventory")({
  head: () => ({
    meta: [
      { title: "Inventory - Seramet" },
      { name: "description", content: "What to buy, and what changed in the stores." },
    ],
  }),
  component: InventoryOverview,
});

const views = [
  { key: "BUY", label: "To buy" },
  { key: "CHANGES", label: "Latest changes" },
] as const;

function InventoryOverview() {
  const { isAllBranches } = useAppContext();
  const branchName = useBranchNames();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const control = useInventoryControlCentre(authoritative);
  useQuietRefresh(control.refresh, authoritative, { eachMinute: false });
  const [view, setView] = useState<(typeof views)[number]["key"]>("BUY");

  const total = (pick: (summary: (typeof control.data)[number]["summary"]) => number) =>
    control.data.reduce((sum, branch) => sum + pick(branch.summary), 0);
  const low = control.data.flatMap((branch) =>
    branch.items
      .map((item) => ({
        ...item,
        branchId: branch.branchId,
        level: stockLevel(item.quantity_minor, item.reorder_point_minor),
        buy: amountToBuy({
          available: item.quantity_available_minor,
          orderAt: item.reorder_point_minor,
          fillTo: item.target_quantity_minor,
        }),
      }))
      .filter((item) => item.level !== "OK"),
  );
  const toBuy = low.sort(
    (a, b) =>
      Number(a.level === "LOW") - Number(b.level === "LOW") ||
      Number(b.buy > 0) - Number(a.buy > 0) ||
      a.name.localeCompare(b.name),
  );
  const changes = control.data
    .flatMap((branch) =>
      branch.controlCentre.movements.map((movement) => ({
        ...movement,
        branchId: branch.branchId,
      })),
    )
    .sort((a, b) =>
      String(b.occurred_at ?? b.business_date ?? "").localeCompare(
        String(a.occurred_at ?? a.business_date ?? ""),
      ),
    )
    .slice(0, 50);
  const expiring = total((summary) => summary.nearExpiryCount);
  const orders = total((summary) => summary.openPurchaseOrderCount);
  const loading = control.data.length ? false : control.status === "error" ? "failed" : true;

  return (
    <AppShell title="Inventory">
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            {
              label: "Stock worth",
              value: formatMoney(toMajor(total((summary) => summary.inventoryValueMinor))),
            },
            {
              label: "Low",
              value: low.filter((item) => item.level === "LOW").length,
              warn: low.some((item) => item.level === "LOW"),
            },
            {
              label: "Out",
              value: low.filter((item) => item.level === "OUT").length,
              warn: low.some((item) => item.level === "OUT"),
            },
          ]}
          loading={loading}
        />
        <ViewChips label="What to show" views={views} value={view} onChange={setView} />
        <PageNote>
          {control.error || (authoritative ? "" : "No connection. Check the internet.")}
        </PageNote>
        {view === "BUY" ? (
          <PlainList
            label="To buy"
            loading={loading}
            emptyText="Nothing to buy."
            rows={toBuy.map((item) => ({
              id: `${item.branchId}:${item.id}`,
              title: item.name,
              sub: [
                `${amount(item.quantity_minor, item.base_unit_symbol)} left`,
                isAllBranches && branchName(item.branchId),
              ]
                .filter(Boolean)
                .join(" · "),
              right: item.buy ? `Buy ${amount(item.buy, item.base_unit_symbol)}` : "",
              status: <LevelStatus level={item.level} />,
              sku: item.sku ?? item.code,
            }))}
          />
        ) : (
          <PlainList
            label="Latest changes"
            loading={loading}
            emptyText="No changes yet."
            rows={changes.map((movement) => ({
              id: movement.id,
              title: movement.name,
              sub: [
                movementWords(movement.movement_type),
                whenWords(movement.occurred_at ?? movement.business_date),
                isAllBranches && branchName(movement.branchId),
              ]
                .filter(Boolean)
                .join(" · "),
              right: signedAmount(movement.quantity_minor, movement.unit_symbol),
              sku: movement.sku ?? movement.code,
            }))}
          />
        )}
        {view === "BUY" && expiring > 0 && (
          <p className="max-w-3xl rounded-xl border border-warning/40 bg-warning-soft px-4 py-3 text-[13px] font-semibold">
            {expiring === 1 ? "1 batch expires soon" : `${expiring} batches expire soon`}
          </p>
        )}
        {view === "BUY" && orders > 0 && (
          <Link
            to="/purchase-orders"
            className="min-h-11 max-w-3xl content-center text-[13px] font-semibold text-primary underline-offset-2 hover:underline"
          >
            {orders === 1 ? "1 order is open" : `${orders} orders are open`}
          </Link>
        )}
      </div>
    </AppShell>
  );
}
