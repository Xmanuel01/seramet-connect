import { useState, type ReactNode } from "react";
import { useReasonPrompt } from "@/components/app/ReasonDialog";
import { TotalsStrip } from "@/components/app/page-parts";
import { RecordFacts, RecordList, RecordSearch } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { PageNote, type useAction } from "@/inventory/inventory-ui";
import { dayWords, whenWords } from "@/inventory/inventory-words";
import type { useInventoryOperations } from "@/inventory/use-inventory-operations";
import { formatMoney, toMajor } from "@/lib/currency";
import { matchesSearch } from "@/lib/matches-search";

/** One thing lost or corrected, whichever kind it is. */
export type LossRow = {
  id: string;
  name: string;
  quantity: string;
  reason: string;
  store: string;
  valueMinor: number;
  notes: string;
  day: string | null;
  status: string;
  decision: string;
};

const order = (row: LossRow) => (row.status === "PENDING" ? 0 : 1);

export function LossList({
  kind,
  path,
  valueLabel,
  record,
  rows,
  operations,
  action,
  mayDecide,
  onRecord,
  form,
}: {
  /** "wastage", "breakage" or "correction". */
  kind: string;
  path: "wastage" | "breakages" | "adjustments";
  valueLabel: string;
  /** What the button that adds one says. */
  record: string;
  rows: LossRow[];
  operations: ReturnType<typeof useInventoryOperations>;
  action: ReturnType<typeof useAction>;
  mayDecide: boolean;
  onRecord: () => void;
  form: ReactNode;
}) {
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState("");
  const [askReason, reasonDialog] = useReasonPrompt();
  const waiting = rows.filter((row) => row.status === "PENDING").length;
  const approved = rows.filter((row) => row.status === "APPROVED");
  const shown = rows
    .filter((row) => matchesSearch(search, [row.name, row.reason, row.store, row.notes]))
    .sort((a, b) => order(a) - order(b));
  const loading = operations.data.length
    ? false
    : operations.status === "error" || operations.control.status === "error"
      ? "failed"
      : true;
  const status = (row: LossRow) => (
    <Status className={row.status === "PENDING" ? "bg-warning-soft text-warning" : undefined}>
      {row.status === "PENDING" ? "To approve" : row.status}
    </Status>
  );
  const value = (row: LossRow) => formatMoney(toMajor(row.valueMinor));

  const decide = async (row: LossRow, decision: "approve" | "reject") => {
    const reason =
      decision === "approve"
        ? "Checked and approved"
        : await askReason({
            title: `Reject ${row.name}?`,
            confirmLabel: "Reject",
            destructive: true,
          });
    if (!reason) return;
    await action.run(
      () =>
        operations.command(
          `/api/seramet/inventory/${path}/${encodeURIComponent(row.id)}/${decision}`,
          { reason },
        ),
      decision === "reject"
        ? "Rejected. Stock stays as it was."
        : path === "breakages"
          ? "Approved."
          : "Approved. Stock is updated.",
    );
  };

  return (
    <>
      {reasonDialog}
      <TotalsStrip
        items={[
          { label: "To approve", value: waiting, warn: waiting > 0 },
          {
            label: valueLabel,
            value: formatMoney(toMajor(approved.reduce((sum, row) => sum + row.valueMinor, 0))),
          },
          { label: "Rejected", value: rows.filter((row) => row.status === "REJECTED").length },
        ]}
        loading={loading}
      />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Btn
          variant="primary"
          className="max-sm:w-full sm:order-2"
          disabled={operations.control.status !== "ready"}
          onClick={onRecord}
        >
          {record}
        </Btn>
        {rows.length > 0 && (
          <RecordSearch
            label="losses"
            placeholder="Search item or reason"
            value={search}
            onChange={setSearch}
          />
        )}
      </div>
      <PageNote>
        {action.notice || action.problem || operations.error || operations.control.error}
      </PageNote>
      <RecordList
        label={record.replace(/^Record |^New /, "")}
        one={kind}
        rows={shown}
        name={(row) => row.name}
        nameLabel="Item"
        openId={openId}
        onOpen={(id) => {
          action.clear();
          setOpenId(id);
        }}
        columns={[
          { label: "Amount", right: true, cell: (row) => row.quantity },
          { label: "Why", cell: (row) => row.reason },
          { label: "Day", cell: (row) => dayWords(row.day), className: "text-muted-foreground" },
          { label: "Cost", right: true, cell: value },
          { label: "Status", cell: status },
        ]}
        phone={(row) => ({
          title: row.name,
          sub: [row.quantity, row.reason, whenWords(row.day)].filter(Boolean).join(" · "),
          amount: value(row),
          status: status(row),
        })}
        heading={(row) => ({ title: row.name, description: dayWords(row.day) })}
        emptyText={rows.length ? "Nothing matches this search." : "Nothing recorded yet."}
        loading={loading}
        notice={action.notice || action.problem}
        sheetHidden={Boolean(form)}
        details={(row) => (
          <RecordFacts
            facts={[
              ["Amount", row.quantity],
              ["Why", row.reason],
              ["Store", row.store],
              ["Cost", value(row)],
              ["Note", row.notes],
              ["Decision", row.status === "PENDING" ? undefined : row.decision],
            ]}
          />
        )}
        actions={(row) =>
          row.status !== "PENDING" ? null : mayDecide ? (
            <div className="grid grid-cols-2 gap-2">
              <Btn
                variant="primary"
                disabled={action.busy}
                onClick={() => void decide(row, "approve")}
              >
                Approve
              </Btn>
              <Btn
                variant="danger"
                disabled={action.busy}
                onClick={() => void decide(row, "reject")}
              >
                Reject
              </Btn>
            </div>
          ) : (
            <p className="text-[13px] text-muted-foreground">Waiting for a manager to approve.</p>
          )
        }
      />
      {form}
    </>
  );
}
