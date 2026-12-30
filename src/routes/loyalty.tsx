import { createFileRoute, Link } from "@tanstack/react-router";
import { Plus, RefreshCw } from "lucide-react";
import { useState, type FormEvent } from "react";
import { AppShell } from "@/components/app/AppShell";
import { PosCustomerPicker } from "@/components/app/PosCustomerPicker";
import { buttonClass } from "@/components/app/button-class";
import { TotalsStrip } from "@/components/app/page-parts";
import { Btn, Panel, PanelHead, Status } from "@/components/app/ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CrmEmpty, CrmError, CrmLoading, readableStatus } from "@/crm/crm-ui";
import { crmErrorMessage, crmFieldClass, useCrmScreenQuery } from "@/crm/use-crm-screen";
import { useCrmApi } from "@/crm/use-crm";
import type { PosCustomerIdentity } from "@/crm/pos-customer-link";
import { useAppContext } from "@/lib/app-context";
import { activeLocale } from "@/lib/currency";
import { formatMinor, parseMajorAmount } from "@/payments/money";
import { permissions } from "@/platform/permissions";

export const Route = createFileRoute("/loyalty")({
  head: () => ({ meta: [{ title: "Loyalty - Seramet" }] }),
  component: Loyalty,
});

type Program = {
  id: string;
  name: string;
  code: string;
  status: string;
  earning_type: string;
  spend_minor_per_point: number | null;
  members: number | null;
  outstanding_points: number | null;
};
type Tier = { id: string; program_id: string; name: string; rank: number; active: number };
type Reward = {
  id: string;
  program_id: string;
  name: string;
  reward_type: string;
  points_cost: number;
  active: number;
};
type ProgramsResponse = { ok: boolean; programs: Program[] };
type TiersResponse = { ok: boolean; tiers: Tier[] };
type RewardsResponse = { ok: boolean; rewards: Reward[] };
type LoyaltyForm = "none" | "program" | "tier" | "reward" | "enrol" | "adjust";
const formTitles: Record<Exclude<LoyaltyForm, "none">, string> = {
  program: "New loyalty program",
  tier: "New level",
  reward: "New reward",
  enrol: "Add a member",
  adjust: "Change a member's points",
};
/** The short code is only for reports, so the name supplies it. */
const codeFrom = (name: string) =>
  name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);

function Loyalty() {
  const { activeTenantId, branchId, branchLabel, hasPermission, platformState } = useAppContext();
  const currency =
    platformState.tenants.find((tenant) => tenant.id === activeTenantId)?.defaultCurrency ?? "";
  const canView = hasPermission(permissions.loyaltyView);
  const canManage = hasPermission(permissions.loyaltyManage);
  const canAdjust = hasPermission(permissions.loyaltyAdjust);
  const { command } = useCrmApi();
  const programs = useCrmScreenQuery<ProgramsResponse>(
    "/api/seramet/crm/loyalty/programs?branchId=" + encodeURIComponent(branchId),
    canView,
  );
  const tiers = useCrmScreenQuery<TiersResponse>(
    "/api/seramet/crm/loyalty/tiers?branchId=" + encodeURIComponent(branchId),
    canView,
  );
  const rewards = useCrmScreenQuery<RewardsResponse>(
    "/api/seramet/crm/loyalty/rewards?branchId=" + encodeURIComponent(branchId),
    canView,
  );
  const [form, setForm] = useState<LoyaltyForm>("none");
  const [selectedProgram, setSelectedProgram] = useState("");
  const [customer, setCustomer] = useState<PosCustomerIdentity | null>(null);
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [cost, setCost] = useState(100);
  const [points, setPoints] = useState(0);
  const [reason, setReason] = useState("");
  const [operationKey, setOperationKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const activeProgram = selectedProgram || programs.data?.programs[0]?.id || "";
  /** Null means the server withholds the figure from this role. */
  const sumOf = (key: "members" | "outstanding_points") => {
    const rows = programs.data?.programs ?? [];
    return rows.some((row) => row[key] === null)
      ? "Hidden"
      : rows.reduce((sum, row) => sum + (row[key] ?? 0), 0);
  };
  const refresh = () => {
    programs.refresh();
    tiers.refresh();
    rewards.refresh();
  };

  function switchForm(next: LoyaltyForm) {
    setForm(next);
    setCode("");
    setName("");
    setCost(next === "tier" ? 1 : 100);
    setPoints(next === "reward" ? 100 : 0);
    setError("");
    setNotice("");
    setOperationKey(crypto.randomUUID());
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    // A name with no Latin letters or digits still needs a code.
    const codeValue =
      code.trim() || codeFrom(name) || crypto.randomUUID().slice(0, 8).toUpperCase();
    try {
      if (form === "program" && canManage) {
        await command("/api/seramet/crm/loyalty/programs", {
          code: codeValue,
          name: name.trim(),
          scopeType: "BRANCH",
          branchId,
          effectiveFrom: new Date().toISOString(),
          earningType: "SPEND",
          spendMinorPerPoint: parseMajorAmount(cost, currency),
          minimumSpendMinor: 0,
          roundingPolicy: "FLOOR",
          expiryType: "NONE",
          eligibleBranchIds: [branchId],
          eligibleChannels: [],
          redemptionRules: {},
        });
      } else if (form === "tier" && canManage) {
        if (!activeProgram) throw new Error("Choose a program first.");
        await command("/api/seramet/crm/loyalty/tiers", {
          programId: activeProgram,
          code: codeValue,
          name: name.trim(),
          rank: Math.max(0, Math.floor(cost)),
          qualificationType: "POINTS_EARNED",
          thresholdMinorOrPoints: Math.max(0, Math.floor(points)),
          effectiveFrom: new Date().toISOString(),
        });
      } else if (form === "reward" && canManage) {
        if (!activeProgram) throw new Error("Choose a program first.");
        await command("/api/seramet/crm/loyalty/rewards", {
          programId: activeProgram,
          code: codeValue,
          name: name.trim(),
          rewardType: "FIXED_DISCOUNT",
          pointsCost: Math.max(1, Math.floor(points)),
          valueMinor: parseMajorAmount(cost, currency),
          validFrom: new Date().toISOString(),
        });
      } else if (form === "enrol" && canManage) {
        if (!activeProgram || !customer) throw new Error("Choose a program and customer.");
        await command("/api/seramet/crm/loyalty/memberships", {
          programId: activeProgram,
          customerId: customer.id,
        });
      } else if (form === "adjust" && canAdjust) {
        if (!activeProgram || !customer || !points || reason.trim().length < 4) {
          throw new Error("Choose a customer, the points to add or take away, and a reason.");
        }
        await command("/api/seramet/crm/loyalty/adjust", {
          programId: activeProgram,
          customerId: customer.id,
          branchId,
          points,
          reason: reason.trim(),
          idempotencyKey: operationKey,
        });
      } else {
        throw new Error("Your role can't do this. Ask the account owner for access.");
      }
      setNotice("Saved.");
      setForm("none");
      setCode("");
      setName("");
      setReason("");
      setOperationKey(crypto.randomUUID());
      refresh();
    } catch (cause) {
      setError(crmErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppShell
      title="Loyalty"
      subtitle={branchLabel}
      actions={
        canView && (
          <>
            {canManage && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={buttonClass("primary")}>
                    <Plus className="h-4 w-4" aria-hidden /> Create
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => switchForm("program")}>
                    Program
                  </DropdownMenuItem>
                  {/* These belong to a program, so the first program comes first. */}
                  {(["enrol", "reward", "tier"] as const).map((key) => (
                    <DropdownMenuItem
                      key={key}
                      disabled={!programs.data?.programs.length}
                      onSelect={() => switchForm(key)}
                    >
                      {{ enrol: "Member", reward: "Reward", tier: "Level" }[key]}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {canAdjust && (
              <Btn disabled={!programs.data?.programs.length} onClick={() => switchForm("adjust")}>
                Change points
              </Btn>
            )}
            <Btn onClick={refresh} title="Refresh" aria-label="Refresh">
              <RefreshCw className="h-4 w-4" />
            </Btn>
          </>
        )
      }
    >
      {!canView ? (
        <Panel className="p-5">
          <CrmEmpty title="Access restricted" body="You can't view loyalty." />
        </Panel>
      ) : (
        <>
          {notice && (
            <p role="status" className="mb-3 text-[12px] text-success">
              {notice}
            </p>
          )}
          {error && (
            <p role="alert" className="mb-3 text-[12px] text-danger">
              {error}
            </p>
          )}
          {form !== "none" && (
            <Panel className="mb-4">
              <PanelHead title={formTitles[form]} />
              <form onSubmit={submit} className="grid gap-3 p-4 md:grid-cols-2">
                {!["program"].includes(form) && (
                  <label className="grid gap-1 text-[12px]">
                    Program
                    <select
                      className={crmFieldClass}
                      value={activeProgram}
                      onChange={(event) => setSelectedProgram(event.target.value)}
                      required
                    >
                      {programs.data?.programs.map((row) => (
                        <option key={row.id} value={row.id}>
                          {row.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {["program", "tier", "reward"].includes(form) && (
                  <>
                    <label className="grid gap-1 text-[12px]">
                      Name
                      <input
                        required
                        maxLength={120}
                        className={crmFieldClass}
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                      />
                    </label>
                    <label className="grid gap-1 text-[12px]">
                      Short code (optional)
                      <input
                        maxLength={40}
                        className={crmFieldClass}
                        value={code}
                        placeholder={codeFrom(name)}
                        onChange={(event) => setCode(event.target.value)}
                      />
                    </label>
                  </>
                )}
                {form === "program" && (
                  <label className="grid gap-1 text-[12px]">
                    Amount spent to earn 1 point ({currency})
                    <input
                      type="number"
                      min={0.01}
                      step={0.01}
                      required
                      className={crmFieldClass}
                      value={cost}
                      onChange={(event) => setCost(Number(event.target.value))}
                    />
                  </label>
                )}
                {form === "tier" && (
                  <>
                    <label className="grid gap-1 text-[12px]">
                      Order (1 is the first level)
                      <input
                        type="number"
                        min={0}
                        step={1}
                        required
                        className={crmFieldClass}
                        value={cost}
                        onChange={(event) => setCost(Number(event.target.value))}
                      />
                    </label>
                    <label className="grid gap-1 text-[12px]">
                      Points needed to reach it
                      <input
                        type="number"
                        min={0}
                        step={1}
                        required
                        className={crmFieldClass}
                        value={points}
                        onChange={(event) => setPoints(Number(event.target.value))}
                      />
                    </label>
                  </>
                )}
                {form === "reward" && (
                  <>
                    <label className="grid gap-1 text-[12px]">
                      Points it costs
                      <input
                        type="number"
                        min={1}
                        step={1}
                        required
                        className={crmFieldClass}
                        value={points}
                        onChange={(event) => setPoints(Number(event.target.value))}
                      />
                    </label>
                    <label className="grid gap-1 text-[12px]">
                      Discount it gives ({currency})
                      <input
                        type="number"
                        min={0.01}
                        step={0.01}
                        required
                        className={crmFieldClass}
                        value={cost}
                        onChange={(event) => setCost(Number(event.target.value))}
                      />
                    </label>
                  </>
                )}
                {["enrol", "adjust"].includes(form) && (
                  <div className="md:col-span-2">
                    <PosCustomerPicker value={customer} disabled={busy} onSelect={setCustomer} />
                  </div>
                )}
                {form === "adjust" && (
                  <>
                    <label className="grid gap-1 text-[12px]">
                      Points (use a minus to take away)
                      <input
                        type="number"
                        step={1}
                        required
                        className={crmFieldClass}
                        value={points}
                        onChange={(event) => setPoints(Number(event.target.value))}
                      />
                    </label>
                    <label className="grid gap-1 text-[12px]">
                      Reason
                      <input
                        required
                        minLength={4}
                        maxLength={500}
                        className={crmFieldClass}
                        value={reason}
                        onChange={(event) => setReason(event.target.value)}
                      />
                    </label>
                  </>
                )}
                <div className="flex gap-2 md:col-span-2">
                  <Btn type="submit" variant="primary" disabled={busy}>
                    {busy ? "Saving..." : "Save"}
                  </Btn>
                  <Btn type="button" onClick={() => switchForm("none")}>
                    Cancel
                  </Btn>
                </div>
              </form>
            </Panel>
          )}
          {programs.status === "loading" ||
          tiers.status === "loading" ||
          rewards.status === "loading" ? (
            <Panel>
              <CrmLoading label="Loading loyalty" />
            </Panel>
          ) : programs.status === "error" ||
            tiers.status === "error" ||
            rewards.status === "error" ? (
            <Panel>
              <CrmError message={programs.error || tiers.error || rewards.error} retry={refresh} />
            </Panel>
          ) : (
            <>
              <TotalsStrip
                items={[
                  { label: "Programs", value: programs.data?.programs.length ?? 0 },
                  { label: "Members", value: sumOf("members") },
                  { label: "Unused points", value: sumOf("outstanding_points") },
                ]}
              />
              <div className="mt-4 grid gap-4 lg:grid-cols-2">
                <Panel>
                  <PanelHead title="Programs" />
                  {(programs.data?.programs.length ?? 0) === 0 ? (
                    <CrmEmpty
                      title="No loyalty program yet"
                      body="Press Create, then Program. You can add members and rewards after that."
                    />
                  ) : (
                    <div className="divide-y divide-border">
                      {programs.data?.programs.map((row) => (
                        <div key={row.id} className="space-y-1 p-4 text-[13px]">
                          <div className="flex justify-between gap-2">
                            <strong>{row.name}</strong>
                            <Status>{readableStatus(row.status)}</Status>
                          </div>
                          <p className="text-[12px] text-muted-foreground">
                            {row.spend_minor_per_point && currency
                              ? `1 point for every ${formatMinor(row.spend_minor_per_point, currency, activeLocale())} spent`
                              : readableStatus(row.earning_type)}
                          </p>
                          {row.members !== null && (
                            <p>
                              {row.members} {row.members === 1 ? "member" : "members"}
                              {row.outstanding_points === null
                                ? ""
                                : ` · ${row.outstanding_points} unused points`}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </Panel>
                <Panel>
                  <PanelHead title="Levels and rewards" />
                  <div className="divide-y divide-border">
                    {tiers.data?.tiers.map((row) => (
                      <div className="p-3 text-[12px]" key={row.id}>
                        Level {row.rank}: {row.name}
                      </div>
                    ))}
                    {rewards.data?.rewards.map((row) => (
                      <div className="p-3 text-[12px]" key={row.id}>
                        Reward: {row.name} · {row.points_cost} points
                      </div>
                    ))}
                    {!tiers.data?.tiers.length && !rewards.data?.rewards.length && (
                      <CrmEmpty
                        title="No levels or rewards yet"
                        body="Add a reward so members have something to spend points on."
                      />
                    )}
                  </div>
                  <p className="border-t border-border p-3 text-[12px] text-muted-foreground">
                    <Link to="/customers" className="font-semibold underline">
                      Customers
                    </Link>{" "}
                    shows each member's own points.
                  </p>
                </Panel>
              </div>
            </>
          )}
        </>
      )}
    </AppShell>
  );
}
