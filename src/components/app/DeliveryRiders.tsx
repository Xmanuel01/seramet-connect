import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { useMemo, useRef, useState } from "react";
import { EnterpriseTable, type EnterpriseColumn } from "@/components/app/EnterpriseTable";
import { Btn, Metric, Panel, PanelHead, Status } from "@/components/app/ui";
import type { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { riderWorkload } from "@/delivery/rider-workload";
import { deliveryDaySummary } from "@/delivery/delivery-day-summary";
import { formatMinor } from "@/payments/money";

type Rider = {
  id: string;
  name: string;
  branch: string;
  shift: string;
  clockedIn: string;
  activeTasks: number;
  completedToday: number;
  deliveryFees: string;
  status: string;
  duty: string;
};

const columns: EnterpriseColumn<Rider>[] = [
  { key: "name", label: "Rider", sortable: true },
  { key: "branch", label: "Branch", sortable: true },
  { key: "shift", label: "Shift", sortable: true },
  { key: "clockedIn", label: "On duty since" },
  { key: "activeTasks", label: "Active", align: "right", sortable: true },
  { key: "completedToday", label: "Completed", align: "right", sortable: true },
  { key: "deliveryFees", label: "Today's invoiced rider fees", align: "right" },
  { key: "status", label: "Status", render: (row) => <Status>{row.status}</Status> },
];

const eligibility = ["Assigned to the branch", "Marked as on duty today"];

const strategies = ["Manual dispatcher assignment"];

export function DeliveryRiders({
  engine,
  onViewTrips,
}: {
  engine: ReturnType<typeof useTransactionEngine>;
  onViewTrips?: (name: string, branch: string) => void;
}) {
  const {
    branch,
    branchId,
    branchRecords,
    activeTenantId,
    branchLabel,
    currentUser,
    isAllBranches,
    matchesBranch,
    timeZone,
    hasPermission,
  } = useAppContext();
  const { state, mutate } = engine;
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [riderDialogScope, setRiderDialogScope] = useState("");
  const [riderDraft, setRiderDraft] = useState({ name: "", shift: "" });
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const scope = `${activeTenantId}:${branchId}:${currentUser.id}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const canAdd = !isAllBranches && hasPermission(permissions.ridersManage);
  const channels = getConfigurationRepository().listOrderChannels(activeTenantId, false);
  const currency = getConfigurationRepository().getTenant(activeTenantId).defaultCurrency;

  const scopedRows = useMemo<Rider[]>(() => {
    const employees = state.employees.filter(
      (employee) =>
        employee.active &&
        employee.role === "Rider" &&
        matchesBranch(employee.branchId ?? employee.branch),
    );
    const summaries = new Map<string, ReturnType<typeof deliveryDaySummary>>();
    return employees.map((employee) => {
      const employeeBranch = branchRecords.find(
        (item) =>
          item.id === employee.branchId || (!employee.branchId && item.name === employee.branch),
      );
      const { today, activeTasks, completedToday } = riderWorkload({
        orders: state.orders,
        channels,
        branchId: employee.branchId ?? employeeBranch?.id ?? branchId,
        legacyBranch: employee.branch,
        rider: employee.name,
        timezone: employeeBranch?.timezone ?? timeZone,
        cutoffMinutes: branchCutoffMinutes(employeeBranch),
      });
      const attendance = state.attendanceRecords.find(
        (record) => record.employeeId === employee.id && record.date === today,
      );
      const scopedBranch = employee.branchId ?? employeeBranch?.id ?? branchId;
      if (!summaries.has(scopedBranch))
        summaries.set(
          scopedBranch,
          deliveryDaySummary(state, {
            tenantId: activeTenantId,
            branchId: scopedBranch,
            businessDate: today,
            timeZone: employeeBranch?.timezone ?? timeZone,
            cutoffMinutes: branchCutoffMinutes(employeeBranch),
            currency,
          }),
        );
      const feeRows = summaries.get(scopedBranch)!.riders;
      const deliveryFees = feeRows.some(
        (row) => !row.riderId && row.name === `${employee.name} (identity unresolved)`,
      )
        ? "Review assignment"
        : formatMinor(
            feeRows.find((row) => row.riderId === employee.id)?.payableMinor ?? 0,
            currency,
          );
      let status =
        attendance?.clockIn && !attendance.clockOut
          ? activeTasks > 0
            ? "In progress"
            : "Available"
          : "Off duty";
      if (attendance?.status === "ABSENT") status = "Absent";
      if (attendance?.status === "ON_LEAVE") status = "On leave";
      if (attendance?.status === "OFF") status = "Off shift";
      return {
        id: employee.id,
        name: employee.name,
        branch: employee.branch,
        shift: employee.shift,
        clockedIn: attendance?.clockIn ?? "-",
        activeTasks,
        completedToday,
        deliveryFees,
        status,
        duty: ["Available", "In progress"].includes(status) ? "On duty" : "Off duty",
      };
    });
  }, [matchesBranch, state, branchId, branchRecords, channels, timeZone, activeTenantId, currency]);

  const available = scopedRows.filter((row) => row.status === "Available");
  const canSetDuty = !isAllBranches && hasPermission(permissions.deliveryDispatch);
  const setDuty = async (row: Rider, onDuty: boolean) => {
    if (!canSetDuty || busy.current) return;
    busy.current = true;
    setSaving(true);
    setNotice("");
    const requestedScope = scope;
    try {
      await mutate("setRiderDuty", { employeeId: row.id, onDuty });
      if (scopeRef.current === requestedScope)
        setNotice(`${row.name} is ${onDuty ? "on duty and can take deliveries" : "off duty"}.`);
    } catch (cause) {
      if (scopeRef.current === requestedScope)
        setNotice(cause instanceof Error ? cause.message : "That wasn't saved. Try again.");
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };
  const rosterColumns: EnterpriseColumn<Rider>[] = canSetDuty
    ? [
        ...columns,
        {
          key: "duty",
          label: "Duty",
          render: (row) => {
            const onDuty = row.duty === "On duty";
            return (
              <Btn
                disabled={saving}
                aria-label={`Mark ${row.name} as ${onDuty ? "off" : "on"} duty`}
                onClick={() => void setDuty(row, !onDuty)}
              >
                {onDuty ? "End duty" : "Start duty"}
              </Btn>
            );
          },
        },
      ]
    : columns;

  const addRider = async () => {
    if (!canAdd || busy.current || riderDialogScope !== scope) return;
    busy.current = true;
    setSaving(true);
    setError("");
    const requestedScope = scope;
    const name = riderDraft.name.trim();
    try {
      const result = await mutate("addRider", {
        name,
        branch: branchId,
        branchId,
        shift: riderDraft.shift.trim(),
      });
      if (scopeRef.current !== requestedScope) return;
      const confirmed = result?.state?.employees.find(
        (row) =>
          row.active &&
          row.role === "Rider" &&
          row.branchId === branchId &&
          row.name.toLowerCase() === name.toLowerCase(),
      );
      if (!confirmed || (result && "offline" in result && result.offline))
        throw new Error("The rider wasn't saved. Try again.");
      setNotice(`${confirmed.name} is saved on the ${branchLabel} rider roster.`);
      setRiderDialogScope("");
    } catch (cause) {
      if (scopeRef.current === requestedScope)
        setError(cause instanceof Error ? cause.message : "Rider could not be saved. Try again.");
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-semibold">Riders</h2>
          <p className="text-sm text-muted-foreground">
            Who is on duty, their trips and delivery fees
          </p>
        </div>
        <Btn
          variant="primary"
          disabled={!canAdd}
          onClick={() => {
            setRiderDraft({ name: "", shift: "" });
            setError("");
            setRiderDialogScope(scope);
          }}
        >
          Add rider
        </Btn>
      </div>
      <Dialog
        open={riderDialogScope === scope}
        onOpenChange={(open) => {
          if (!open && !busy.current) setRiderDialogScope("");
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add rider</DialogTitle>
            <DialogDescription>Sign-in is set up in Employees.</DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void addRider();
            }}
          >
            <label className="grid gap-1 text-sm">
              Rider name
              <input
                aria-label="Rider name"
                required
                minLength={2}
                maxLength={120}
                disabled={saving}
                value={riderDraft.name}
                onChange={(event) => setRiderDraft({ ...riderDraft, name: event.target.value })}
                className="h-10 rounded-md border border-border bg-background px-3"
              />
            </label>
            <label className="grid gap-1 text-sm">
              Shift (HH:MM-HH:MM)
              <input
                aria-label="Rider shift"
                required
                pattern="([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]"
                disabled={saving}
                value={riderDraft.shift}
                onChange={(event) => setRiderDraft({ ...riderDraft, shift: event.target.value })}
                className="h-10 rounded-md border border-border bg-background px-3"
              />
            </label>
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Btn disabled={saving} onClick={() => setRiderDialogScope("")}>
                Cancel
              </Btn>
              <Btn type="submit" variant="primary" disabled={saving}>
                {saving ? "Saving..." : "Save rider"}
              </Btn>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      {notice && (
        <div
          role="status"
          className="mb-4 rounded-md border border-border bg-card px-4 py-3 text-[13px] font-medium"
        >
          {notice}
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric label="Riders on roster" value={scopedRows.length} />
        <Metric label="Available now" value={available.length} />
        <Metric
          label="Active deliveries"
          value={scopedRows.reduce((sum, row) => sum + row.activeTasks, 0)}
        />
        <Metric
          label="Delivered today"
          value={scopedRows.reduce((sum, row) => sum + row.completedToday, 0)}
        />
      </div>
      <Panel className="mt-4">
        <PanelHead title="Rider roster" />
        <EnterpriseTable
          rows={scopedRows}
          columns={rosterColumns}
          filters={[`Branch: ${branch}`]}
          exportName="delivery-riders"
          renderExpanded={(row) => (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                <div>
                  <p className="text-muted-foreground">Shift</p>
                  <strong>{row.shift}</strong>
                </div>
                <div>
                  <p className="text-muted-foreground">Active trips</p>
                  <strong>{row.activeTasks}</strong>
                </div>
                <div>
                  <p className="text-muted-foreground">Completed today</p>
                  <strong>{row.completedToday}</strong>
                </div>
                <div>
                  <p className="text-muted-foreground">Invoiced delivery fees</p>
                  <strong>{row.deliveryFees}</strong>
                </div>
              </div>
              {onViewTrips && (
                <Btn onClick={() => onViewTrips(row.name, row.branch)}>View active trips</Btn>
              )}
            </div>
          )}
        />
      </Panel>
      <details className="mt-4 rounded-lg border border-border bg-card p-4">
        <summary className="cursor-pointer text-sm font-semibold">
          Rider assignment information
        </summary>
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <Panel>
            <PanelHead title="Eligibility rules" />
            <ul className="space-y-2 px-4 py-4 text-[13px]">
              {eligibility.map((rule) => (
                <li key={rule} className="flex items-center gap-2">
                  <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                  {rule}
                </li>
              ))}
            </ul>
          </Panel>
          <Panel>
            <PanelHead title="Assignment strategy" />
            <div className="flex flex-wrap gap-2 px-4 py-4">
              {strategies.map((strategy) => (
                <Status key={strategy}>{strategy}</Status>
              ))}
            </div>
          </Panel>
        </div>
      </details>
    </>
  );
}
