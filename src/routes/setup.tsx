import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Building2,
  Check,
  ChevronRight,
  CircleCheck,
  FileUp,
  Plug,
  type LucideIcon,
} from "lucide-react";
import { AppShell } from "@/components/app/AppShell";
import { Panel } from "@/components/app/ui";
import { useAppContext } from "@/lib/app-context";
import { getSerametAccessToken } from "@/lib/access-token";
import { canAccessPath } from "@/platform/module-access-registry";
import { useSetupCentre } from "@/onboarding/use-setup-centre";
import { setupJourneyProgress } from "@/onboarding/setup-journey";
import type { SetupSection } from "@/onboarding/types";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/setup")({
  head: () => ({ meta: [{ title: "Setup - Seramet" }] }),
  component: SetupHome,
});

type HubLink = { label: string; to: string; section?: SetupSection; path?: string };

const restaurantLinks: HubLink[] = [
  { label: "Business details", to: "/seramet-setup", section: "BUSINESS_PROFILE" },
  { label: "Branches and opening hours", to: "/branches" },
  { label: "Tables", to: "/tables" },
  { label: "Taxes", to: "/tax-centre" },
  { label: "Staff, roles and access", to: "/settings" },
  { label: "All settings", to: "/settings" },
];
const connectionLinks: HubLink[] = [
  { label: "Payment methods", to: "/seramet-setup", section: "PAYMENTS" },
  { label: "Receipt and invoice details", to: "/seramet-printers" },
  { label: "Delivery apps", to: "/integrations" },
  { label: "Printers, tills and devices", to: "/seramet-printers" },
];
const dataLinks: HubLink[] = [
  { label: "Menu from a spreadsheet", to: "/menu-import" },
  { label: "Past sales from your old POS", to: "/menu-import" },
  { label: "Menu photos", to: "/menu-images" },
];

/**
 * One calm place to set up and run the restaurant: where setup stands and what to do next,
 * then the restaurant, its connections and its data. Technical detail sits behind Advanced.
 */
function SetupHome() {
  const { moduleAccess, branchLabel } = useAppContext();
  const can = (path: string) => canAccessPath(moduleAccess, path);
  return (
    <AppShell
      title="Setup"
      subtitle={branchLabel}
      actions={can("/system-health") ? <HealthBadge /> : undefined}
    >
      {can("/seramet-setup") && <JourneyCard />}
      <div className="mt-4 grid gap-4 md:grid-cols-3">
        <HubCard icon={Building2} title="Your restaurant" links={restaurantLinks} can={can} />
        <HubCard icon={Plug} title="Connections" links={connectionLinks} can={can} />
        <HubCard icon={FileUp} title="Bring in your data" links={dataLinks} can={can} />
      </div>
      {can("/system-health") && (
        <div className="mt-6 text-[12px] text-muted-foreground">
          <Link to="/system-health" className="font-semibold text-primary hover:underline">
            Advanced
          </Link>{" "}
          — background tasks, backups and version, for Seramet support.
        </div>
      )}
    </AppShell>
  );
}

function JourneyCard() {
  const centre = useSetupCentre();
  const stages = centre.setup?.stages ?? [];
  const { steps, done, next } = setupJourneyProgress(stages);
  const loading = !centre.setup;
  return (
    <Panel className="p-4 md:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[16px] font-semibold">Getting started</h2>
        <span className="text-[12px] text-muted-foreground">
          {loading ? "Checking your setup…" : `${done} of ${steps.length} done`}
        </span>
      </div>
      <ol
        aria-label="Setup steps"
        className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-5 xl:grid-cols-10"
      >
        {steps.map((step, index) => {
          const isNext = !loading && next?.key === step.key;
          return (
            <li key={step.key}>
              <Link
                to="/seramet-setup"
                search={{ section: step.sections[0] }}
                className="group flex flex-col items-center gap-1.5 rounded-lg p-1 text-center hover:bg-secondary"
              >
                <span
                  className={cn(
                    "grid h-8 w-8 place-items-center rounded-full border text-[12px] font-semibold",
                    step.state === "DONE" && "border-success/30 bg-success-soft text-success",
                    step.state === "BLOCKED" && "border-warning/40 bg-warning-soft text-warning",
                    step.state !== "DONE" &&
                      step.state !== "BLOCKED" &&
                      (isNext
                        ? "border-primary text-primary"
                        : "border-border text-muted-foreground"),
                  )}
                  aria-hidden="true"
                >
                  {step.state === "DONE" ? <Check className="h-4 w-4" /> : index + 1}
                </span>
                <span
                  className={cn(
                    "text-[11px] leading-tight",
                    isNext ? "font-semibold text-primary" : "text-muted-foreground",
                    step.state === "DONE" && "text-foreground",
                  )}
                >
                  {step.label}
                  <span className="sr-only">
                    {step.state === "DONE"
                      ? " (done)"
                      : step.state === "BLOCKED"
                        ? " (needs attention)"
                        : isNext
                          ? " (next)"
                          : ""}
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ol>
      {!loading && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
          <span className="text-[13px] text-muted-foreground">
            {next
              ? next.blockers > 0
                ? `Next: ${next.label} — ${next.blockers} thing${next.blockers === 1 ? "" : "s"} to fix`
                : `Next: ${next.label}`
              : "Everything is set up. You can review any step at any time."}
          </span>
          {next && (
            <Link
              to="/seramet-setup"
              search={{ section: next.sections[0] }}
              className="inline-flex h-9 items-center gap-1 rounded-md bg-primary px-3 text-[13px] font-semibold text-primary-foreground hover:opacity-90"
            >
              Continue <ChevronRight className="h-4 w-4" />
            </Link>
          )}
        </div>
      )}
    </Panel>
  );
}

function HubCard({
  icon: Icon,
  title,
  links,
  can,
}: {
  icon: LucideIcon;
  title: string;
  links: HubLink[];
  can: (path: string) => boolean;
}) {
  const visible = links.filter((link) => can(link.to));
  if (!visible.length) return null;
  return (
    <Panel className="p-4">
      <Icon className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
      <h2 className="mt-2 text-[15px] font-semibold">{title}</h2>
      <ul className="mt-2 divide-y divide-border">
        {visible.map((link) => (
          <li key={link.label}>
            <Link
              to={link.to}
              {...(link.section ? { search: { section: link.section } } : {})}
              className="flex items-center justify-between gap-2 py-2 text-[13px] hover:text-primary"
            >
              {link.label}
              <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            </Link>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** "Everything is working" or a plain warning that opens the details. */
function HealthBadge() {
  const { activeTenantId, branchId, currentUser } = useAppContext();
  const [state, setState] = useState<"checking" | "ok" | "attention">("checking");
  useEffect(() => {
    let active = true;
    const token = getSerametAccessToken();
    void fetch("/api/seramet/system/health", {
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "x-seramet-tenant-id": activeTenantId,
        "x-seramet-user-id": currentUser.id,
        "x-seramet-branch-id": branchId,
      },
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("unavailable");
        const health = (await response.json()) as {
          database?: { status?: string };
          queue?: { status?: string };
          deadLetters?: number;
          workers?: Array<{ status: string; count: number }>;
        };
        const working = (status?: string) => status === "available" || status === "ok";
        const failed =
          (health.deadLetters ?? 0) +
          (health.workers ?? [])
            .filter((row) => row.status === "FAILED" || row.status === "DEAD_LETTER")
            .reduce((sum, row) => sum + Number(row.count), 0);
        if (active)
          setState(
            working(health.database?.status) && working(health.queue?.status) && failed === 0
              ? "ok"
              : "attention",
          );
      })
      .catch(() => {
        if (active) setState("attention");
      });
    return () => {
      active = false;
    };
  }, [activeTenantId, branchId, currentUser.id]);
  if (state === "checking") return null;
  return state === "ok" ? (
    <span className="inline-flex items-center gap-1.5 rounded-md bg-success-soft px-2.5 py-1 text-[12px] font-semibold text-success">
      <CircleCheck className="h-4 w-4" aria-hidden="true" /> Everything is working
    </span>
  ) : (
    <Link
      to="/system-health"
      className="inline-flex items-center gap-1.5 rounded-md bg-warning-soft px-2.5 py-1 text-[12px] font-semibold text-warning"
    >
      <AlertTriangle className="h-4 w-4" aria-hidden="true" /> Something needs attention
    </Link>
  );
}
