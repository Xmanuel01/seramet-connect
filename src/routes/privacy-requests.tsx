import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip } from "@/components/app/page-parts";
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

export const Route = createFileRoute("/privacy-requests")({
  head: () => ({ meta: [{ title: "Privacy Requests - Seramet" }] }),
  component: PrivacyRequests,
});

type PrivacyRow = {
  id: string;
  customer_id: string;
  display_name: string;
  request_type: string;
  status: string;
  request_reference: string;
  requested_at: string;
  completed_at?: string;
};

const requestLabels: Record<string, string> = {
  ACCESS: "See their details",
  EXPORT: "Get a copy of their details",
  CORRECTION: "Correct their details",
  ANONYMIZATION: "Remove their details",
  DELETION_WHERE_PERMITTED: "Delete what the law allows",
  MARKETING_OPTOUT: "Stop marketing messages",
};
const requestLabel = (type: string) => requestLabels[type] ?? readableStatus(type);

function PrivacyRequests() {
  const { branchLabel } = useAppContext();
  const { command, scopedPath } = useCrmApi();
  const requests = useCrmQuery<{ requests: PrivacyRow[] }>(
    scopedPath("/api/seramet/crm/privacy?limit=200"),
  );
  const customers = useCrmQuery<{ customers: CustomerSummary[] }>(
    scopedPath("/api/seramet/crm/customers?limit=100"),
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState({ customerId: "", requestType: "ACCESS", requestReference: "" });
  const rows = requests.data?.requests ?? [];
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState("");
  const openCount = rows.filter((row) => !["COMPLETED", "REJECTED"].includes(row.status)).length;
  const statusOf = (row: PrivacyRow) => <Status>{readableStatus(row.status)}</Status>;

  const create = async () => {
    if (!form.customerId || !form.requestReference.trim()) return;
    setBusy("create");
    try {
      await command("/api/seramet/crm/privacy", {
        customerId: form.customerId,
        requestType: form.requestType,
        requestReference: form.requestReference.trim(),
      });
      setCreateOpen(false);
      setForm({ customerId: "", requestType: "ACCESS", requestReference: "" });
      setNotice(
        ["ACCESS", "EXPORT"].includes(form.requestType)
          ? "Export is being prepared."
          : "Request saved for review.",
      );
      await requests.refresh();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Privacy request could not be created");
    } finally {
      setBusy("");
    }
  };
  const anonymize = async (requestId: string) => {
    setBusy(requestId);
    try {
      await command("/api/seramet/crm/privacy/anonymize", {
        requestId,
        reason: "Verified privacy request approved by authorized operator",
      });
      setNotice("Customer details removed. Sales records are kept.");
      await requests.refresh();
    } catch (error) {
      setNotice(
        error instanceof Error ? error.message : "Their details weren't removed. Try again.",
      );
    } finally {
      setBusy("");
    }
  };

  return (
    <AppShell
      title="Privacy requests"
      subtitle={branchLabel}
      actions={
        <Btn variant="primary" onClick={() => setCreateOpen(true)}>
          New request
        </Btn>
      }
    >
      {notice && (
        <div className="mb-3 rounded-md border border-border bg-secondary/50 px-3 py-2 text-[12px] font-medium">
          {notice}
        </div>
      )}
      {requests.status === "loading" && !requests.data ? (
        <CrmLoading />
      ) : requests.status === "error" ? (
        <Panel>
          <CrmError message={requests.error} retry={() => void requests.refresh()} />
        </Panel>
      ) : (
        <>
          <div className="grid gap-3">
            <TotalsStrip
              items={[
                { label: "Not finished", value: openCount, warn: openCount > 0 },
                { label: "Finished", value: rows.length - openCount },
              ]}
            />
            <RecordSearch
              label="privacy requests"
              placeholder="Customer or reference"
              value={search}
              onChange={setSearch}
            />
            <RecordList
              label="Privacy requests"
              one="request"
              nameLabel="Customer"
              rows={rows.filter((row) =>
                matchesSearch(search, [row.display_name, row.request_reference]),
              )}
              name={(row) => row.display_name}
              openId={openId}
              onOpen={setOpenId}
              columns={[
                {
                  label: "Wants",
                  cell: (row) => requestLabel(row.request_type),
                  className: "font-medium",
                },
                {
                  label: "Asked",
                  cell: (row) => shortDate(row.requested_at),
                  className: "text-muted-foreground",
                },
                { label: "Status", cell: statusOf },
              ]}
              phone={(row) => ({
                title: row.display_name,
                sub: `${requestLabel(row.request_type)} · ${shortDate(row.requested_at)}`,
                amount: "",
                status: statusOf(row),
              })}
              heading={(row) => ({
                title: row.display_name,
                description: `${requestLabel(row.request_type)} · ${shortDate(row.requested_at)}`,
              })}
              details={(row) => (
                <div className="space-y-3 text-[13px]">
                  {statusOf(row)}
                  <RecordFacts
                    facts={[
                      ["Reference", row.request_reference],
                      ["Finished", row.completed_at ? shortDate(row.completed_at) : undefined],
                    ]}
                  />
                </div>
              )}
              actions={(row) =>
                ["ANONYMIZATION", "DELETION_WHERE_PERMITTED"].includes(row.request_type) &&
                row.status !== "COMPLETED" ? (
                  <Btn
                    variant="danger"
                    disabled={busy === row.id}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Remove ${row.display_name}'s details for good? This can't be undone. Sales records are kept.`,
                        )
                      )
                        void anonymize(row.id);
                    }}
                  >
                    {busy === row.id ? "Removing..." : "Remove their details"}
                  </Btn>
                ) : null
              }
              emptyText={
                rows.length ? "No requests match this search." : "No privacy requests yet."
              }
              notice={notice}
            />
          </div>
        </>
      )}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-[540px] border-border bg-card">
          <DialogHeader>
            <DialogTitle>New privacy request</DialogTitle>
            <DialogDescription>Check who the customer is first.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <Select
              label="Customer"
              value={form.customerId}
              onChange={(value) => setForm((current) => ({ ...current, customerId: value }))}
              options={[
                { value: "", label: "Select verified customer" },
                ...(customers.data?.customers.map((customer) => ({
                  value: customer.id,
                  label: `${customer.displayName} - ${customer.customerCode}`,
                })) ?? []),
              ]}
            />
            <Select
              label="Request type"
              value={form.requestType}
              onChange={(value) => setForm((current) => ({ ...current, requestType: value }))}
              options={[
                "ACCESS",
                "EXPORT",
                "CORRECTION",
                "ANONYMIZATION",
                "DELETION_WHERE_PERMITTED",
                "MARKETING_OPTOUT",
              ].map((value) => ({ value, label: requestLabel(value) }))}
            />
            <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
              Verification reference
              <input
                value={form.requestReference}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    requestReference: event.target.value.slice(0, 128),
                  }))
                }
                className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none focus:border-primary"
              />
            </label>
            <div className="rounded-md bg-warning-soft px-3 py-2 text-[12px] text-warning">
              Don&apos;t put ID numbers or private details in the reference.
            </div>
            <div className="flex justify-end gap-2 border-t border-border pt-3">
              <Btn onClick={() => setCreateOpen(false)}>Cancel</Btn>
              <Btn
                variant="primary"
                disabled={busy === "create" || !form.customerId || !form.requestReference.trim()}
                onClick={() => void create()}
              >
                {busy === "create" ? "Submitting..." : "Submit request"}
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
