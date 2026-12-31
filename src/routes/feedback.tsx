import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordFacts, RecordList, RecordSearch } from "@/components/app/RecordList";
import { Btn, Panel, Status } from "@/components/app/ui";
import { CrmError, CrmLoading, readableStatus, shortDate } from "@/crm/crm-ui";
import type { CustomerSummary } from "@/crm/types";
import { useCrmApi, useCrmQuery } from "@/crm/use-crm";
import { useAppContext } from "@/lib/app-context";
import { matchesSearch } from "@/lib/matches-search";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export const Route = createFileRoute("/feedback")({
  head: () => ({ meta: [{ title: "Customer Feedback - Seramet" }] }),
  component: Feedback,
});

type FeedbackRow = {
  id: string;
  customer_id?: string;
  display_name?: string;
  order_id?: string;
  category: string;
  survey_type: string;
  rating: number;
  comment?: string;
  status: string;
  owner_id?: string;
  submitted_at: string;
};
type CategoryRow = { id: string; code: string; name: string; active: number };

const feedbackViews = [
  { key: "all", label: "All" },
  { key: "open", label: "Not dealt with" },
] as const;
type FeedbackView = (typeof feedbackViews)[number]["key"];

function Feedback() {
  const { branchId, branchLabel } = useAppContext();
  const { command, scopedPath } = useCrmApi();
  const feedback = useCrmQuery<{ feedback: FeedbackRow[] }>(
    scopedPath("/api/seramet/crm/feedback?limit=200"),
  );
  const categories = useCrmQuery<{ categories: CategoryRow[] }>(
    "/api/seramet/crm/feedback/categories",
  );
  const customers = useCrmQuery<{ customers: CustomerSummary[] }>(
    scopedPath("/api/seramet/crm/customers?limit=100"),
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState({
    customerId: "",
    categoryId: "",
    surveyType: "GENERAL",
    rating: "5",
    comment: "",
  });
  const rows = feedback.data?.feedback ?? [];
  const [search, setSearch] = useState("");
  const [view, setView] = useState<FeedbackView>("all");
  const [openId, setOpenId] = useState("");
  const nameOf = (row: FeedbackRow) => row.display_name ?? "No name";
  const statusOf = (row: FeedbackRow) => <Status>{readableStatus(row.status)}</Status>;
  const openRows = rows.filter((row) => !["RESOLVED", "DISMISSED"].includes(row.status));
  const visible = (view === "open" ? openRows : rows).filter((row) =>
    matchesSearch(search, [row.display_name, row.order_id, row.comment, row.category]),
  );
  const npsRows = rows.filter((row) => row.survey_type === "NPS");
  const nps = npsRows.length
    ? Math.round(
        ((npsRows.filter((row) => row.rating >= 9).length -
          npsRows.filter((row) => row.rating <= 6).length) *
          100) /
          npsRows.length,
      )
    : null;
  const csatRows = rows.filter((row) => row.survey_type === "CSAT");
  const csat = csatRows.length
    ? csatRows.reduce((sum, row) => sum + row.rating, 0) / csatRows.length
    : null;

  const submit = async () => {
    if (!form.categoryId) return;
    setBusy("create");
    try {
      await command("/api/seramet/crm/feedback", {
        branchId,
        ...(form.customerId ? { customerId: form.customerId } : {}),
        categoryId: form.categoryId,
        surveyType: form.surveyType,
        rating: Number(form.rating),
        ...(form.comment.trim() ? { comment: form.comment.trim() } : {}),
        source: "OPERATOR_ENTRY",
      });
      setCreateOpen(false);
      setForm({ customerId: "", categoryId: "", surveyType: "GENERAL", rating: "5", comment: "" });
      setNotice("Feedback saved.");
      await feedback.refresh();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Feedback could not be recorded");
    } finally {
      setBusy("");
    }
  };
  const transition = async (id: string, status: "IN_REVIEW" | "FOLLOW_UP" | "RESOLVED") => {
    setBusy(id);
    try {
      await command("/api/seramet/crm/feedback/resolve", {
        feedbackId: id,
        status,
        note: `Moved to ${status} from the feedback queue`,
      });
      await feedback.refresh();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "That wasn't saved. Try again.");
    } finally {
      setBusy("");
    }
  };

  return (
    <AppShell
      title="Customer feedback"
      subtitle={branchLabel}
      actions={
        <Btn variant="primary" onClick={() => setCreateOpen(true)}>
          Record feedback
        </Btn>
      }
    >
      {notice && (
        <div className="mb-3 rounded-md border border-border bg-secondary/50 px-3 py-2 text-[12px] font-medium">
          {notice}
        </div>
      )}
      {feedback.status === "loading" && !feedback.data ? (
        <CrmLoading />
      ) : feedback.status === "error" ? (
        <Panel>
          <CrmError message={feedback.error} retry={() => void feedback.refresh()} />
        </Panel>
      ) : (
        <>
          <div className="grid gap-3">
            <TotalsStrip
              items={[
                { label: "Not dealt with", value: openRows.length, warn: openRows.length > 0 },
                { label: "Would recommend us (NPS)", value: nps ?? "—" },
                { label: "Satisfaction", value: csat === null ? "—" : `${csat.toFixed(1)}/10` },
              ]}
            />
            <RecordSearch
              label="feedback"
              placeholder="Customer, order or comment"
              value={search}
              onChange={setSearch}
            />
            <ViewChips
              label="Which feedback"
              views={feedbackViews}
              value={view}
              onChange={(next) => {
                setView(next);
                setOpenId("");
              }}
            />
            <RecordList
              label="Feedback"
              one="comment"
              nameLabel="Customer"
              rows={visible}
              name={nameOf}
              openId={openId}
              onOpen={setOpenId}
              columns={[
                {
                  label: "Said",
                  cell: (row) => (
                    <span className="line-clamp-2">{row.comment || "No comment"}</span>
                  ),
                },
                { label: "About", cell: (row) => row.category, className: "text-muted-foreground" },
                {
                  label: "Date",
                  cell: (row) => shortDate(row.submitted_at),
                  className: "whitespace-nowrap text-muted-foreground",
                },
                { label: "Status", cell: statusOf },
                { label: "Rating", cell: (row) => `${row.rating}/10`, right: true },
              ]}
              phone={(row) => ({
                title: row.comment || nameOf(row),
                sub: `${nameOf(row)} · ${row.category} · ${shortDate(row.submitted_at)}`,
                amount: `${row.rating}/10`,
                status: statusOf(row),
              })}
              heading={(row) => ({
                title: `${nameOf(row)}, ${row.rating}/10`,
                description: `${row.category} · ${shortDate(row.submitted_at)}`,
              })}
              details={(row) => (
                <div className="space-y-3 text-[13px]">
                  {statusOf(row)}
                  <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {row.comment || "No comment"}
                  </p>
                  <RecordFacts
                    facts={[
                      ["Order", row.order_id],
                      ["Survey", readableStatus(row.survey_type)],
                    ]}
                  />
                </div>
              )}
              actions={(row) =>
                ["RESOLVED", "DISMISSED"].includes(row.status) ? null : (
                  <div className="grid gap-2">
                    <Btn
                      variant="primary"
                      disabled={busy === row.id}
                      onClick={() => void transition(row.id, "RESOLVED")}
                    >
                      Mark as dealt with
                    </Btn>
                    <div className="grid grid-cols-2 gap-2">
                      {row.status === "OPEN" && (
                        <Btn
                          disabled={busy === row.id}
                          onClick={() => void transition(row.id, "IN_REVIEW")}
                        >
                          Look into it
                        </Btn>
                      )}
                      {["OPEN", "IN_REVIEW"].includes(row.status) && (
                        <Btn
                          disabled={busy === row.id}
                          onClick={() => void transition(row.id, "FOLLOW_UP")}
                        >
                          Follow up
                        </Btn>
                      )}
                    </div>
                  </div>
                )
              }
              emptyText={rows.length ? "No feedback matches this view." : "No feedback yet."}
              notice={notice}
            />
          </div>
        </>
      )}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-[560px] border-border bg-card">
          <DialogHeader>
            <DialogTitle>Record customer feedback</DialogTitle>
            <DialogDescription className="flex items-center gap-1">
              Link a customer only when known.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <Select
              label="Customer (optional)"
              value={form.customerId}
              onChange={(value) => setForm((current) => ({ ...current, customerId: value }))}
              options={[
                { value: "", label: "Anonymous" },
                ...(customers.data?.customers.map((customer) => ({
                  value: customer.id,
                  label: customer.displayName,
                })) ?? []),
              ]}
            />
            <div className="grid gap-3 sm:grid-cols-2">
              <Select
                label="Category"
                value={form.categoryId}
                onChange={(value) => setForm((current) => ({ ...current, categoryId: value }))}
                options={[
                  { value: "", label: "Select category" },
                  ...(categories.data?.categories
                    .filter((category) => category.active)
                    .map((category) => ({ value: category.id, label: category.name })) ?? []),
                ]}
              />
              <Select
                label="Survey type"
                value={form.surveyType}
                onChange={(value) => setForm((current) => ({ ...current, surveyType: value }))}
                options={["GENERAL", "NPS", "CSAT"].map((value) => ({
                  value,
                  label: readableStatus(value),
                }))}
              />
            </div>
            <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
              Rating: {form.rating}/10
              <input
                type="range"
                min="0"
                max="10"
                step="1"
                value={form.rating}
                onChange={(event) =>
                  setForm((current) => ({ ...current, rating: event.target.value }))
                }
              />
            </label>
            <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
              Comment
              <textarea
                value={form.comment}
                onChange={(event) =>
                  setForm((current) => ({ ...current, comment: event.target.value.slice(0, 2000) }))
                }
                className="min-h-24 rounded-md border border-border bg-card p-3 text-[13px] text-foreground outline-none focus:border-primary"
              />
            </label>
            <div className="flex justify-end gap-2 border-t border-border pt-3">
              <Btn onClick={() => setCreateOpen(false)}>Cancel</Btn>
              <Btn
                variant="primary"
                disabled={busy === "create" || !form.categoryId}
                onClick={() => void submit()}
              >
                {busy === "create" ? "Saving..." : "Save feedback"}
              </Btn>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}

function Select({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
}) {
  return (
    <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
      {label}
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none focus:border-primary"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
