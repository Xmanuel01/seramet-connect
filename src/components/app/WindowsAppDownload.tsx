import { hubClient, useHubScope } from "@/hooks/use-hub-execution";
import { isHubMode } from "@/lib/hybrid-hub-client";
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Circle, Download, Loader2 } from "lucide-react";
import { BranchActivation } from "@/components/app/BranchActivation";
import { Btn } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useAppContext } from "@/lib/app-context";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import {
  createBranchPcSetup,
  type BranchPcSetup,
  type BranchPcStatus,
  type LocalApp,
  type OfflineSales,
  type SetupStep,
} from "@/lib/branch-pc-setup";
import { windowsRuntimeDownloadPath, windowsRuntimeVersion } from "@/lib/windows-runtime-download";

const stepLabels: Record<string, string> = {
  ENROLLED: "Connected to this branch",
  DATA_DOWNLOADED: "Branch records copied",
  MIGRATION_VERIFIED: "Copy matches Seramet online",
  CLOUD_CONNECTIVITY: "Internet connection",
  PRINTERS: "Printers",
  BACKUP: "First backup",
  READINESS: "Final checks",
};
const inputClass =
  "h-10 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-primary";

/**
 * The Windows app at the foot of the navigation, for people who may set up devices: download it,
 * then connect the computer this page is open on. The set-up keeps running if the dialog closes.
 */
export function WindowsAppDownload({ collapsed }: { collapsed: boolean }) {
  const { activeTenantId, branchId, branch, isAllBranches, currentUser } = useAppContext();
  const [open, setOpen] = useState(false);
  const setup = useMemo(
    () =>
      createBranchPcSetup({
        scope: { tenantId: activeTenantId, branchId },
        cloudFetch: authenticatedFetch,
        localFetch: (input, init) => fetch(input, init),
        storage: typeof window === "undefined" ? null : window.localStorage,
      }),
    [activeTenantId, branchId],
  );
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label="Download Windows app"
          title={collapsed ? "Download Windows app" : undefined}
          className="flex items-center gap-2 border-t border-border px-4 py-3 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <Download className="h-4 w-4 shrink-0" />
          {!collapsed && <span className="truncate">Download Windows app</span>}
        </button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Seramet for Windows</DialogTitle>
          <DialogDescription>
            Early version {windowsRuntimeVersion}, for one main PC in a branch.
          </DialogDescription>
        </DialogHeader>
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          Selling needs the internet unless offline sales are turned on for the branch. M-Pesa and
          card payments always need it.
        </p>
        <section aria-label="Download" className="space-y-2">
          <h3 className="text-sm font-semibold">1. Install the app on the branch's main PC</h3>
          <p className="text-sm text-muted-foreground">
            Needs 64-bit Windows 10 or 11 and an administrator. Open the download and it installs by
            itself, then opens Seramet in its own window. Windows will warn that it doesn't
            recognise the app, because it isn't signed yet: choose More info, then Run anyway.
          </p>
          <p className="text-sm text-muted-foreground">
            The first time, it asks whether to pin it to the taskbar. After that, open Seramet from
            the taskbar, desktop or Start menu. Sign in once in the app; it does not share the
            browser's sign-in.
          </p>
          <a
            href={windowsRuntimeDownloadPath}
            className="inline-flex min-h-10 items-center gap-2 rounded-md border border-border px-3 text-sm font-semibold hover:bg-secondary"
          >
            <Download className="h-4 w-4" /> Download for Windows
          </a>
        </section>
        <section aria-label="Connect this PC" className="space-y-3 border-t border-border pt-4">
          <h3 className="text-sm font-semibold">2. Connect this PC</h3>
          {isAllBranches ? (
            <p className="text-sm text-muted-foreground">
              Choose one branch at the top of the page first.
            </p>
          ) : (
            open && (
              <ConnectThisPc
                key={`${activeTenantId}:${branchId}`}
                setup={setup}
                scope={{ tenantId: activeTenantId, branchId }}
                branch={branch}
                userId={currentUser?.id ?? ""}
              />
            )
          )}
        </section>
      </DialogContent>
    </Dialog>
  );
}

function ConnectThisPc({
  setup,
  scope,
  branch,
  userId,
}: {
  setup: BranchPcSetup;
  scope: { tenantId: string; branchId: string };
  branch: string;
  userId: string;
}) {
  const [app, setApp] = useState<LocalApp | null>(null);
  const [status, setStatus] = useState<BranchPcStatus | null>(null);
  const [name, setName] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState<"" | "checking" | "connecting" | "other">("checking");
  const [message, setMessage] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const mounted = useRef(true);

  const run = async (kind: "checking" | "connecting" | "other", work: () => Promise<unknown>) => {
    setBusy(kind);
    setMessage("");
    let failure = "";
    try {
      await work();
    } catch (error) {
      failure = error instanceof Error ? error.message : "That didn't work. Try again.";
    }
    try {
      const [nextApp, nextStatus] = await Promise.all([setup.localApp(), setup.status()]);
      if (!mounted.current) return;
      setApp(nextApp);
      setStatus(nextStatus);
    } catch (error) {
      failure ||= error instanceof Error ? error.message : "Couldn't check this PC. Try again.";
    }
    if (!mounted.current) return;
    setMessage(failure);
    setBusy("");
  };

  useEffect(() => {
    mounted.current = true;
    void run("checking", async () => undefined);
    return () => {
      mounted.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per branch; the parent keys it
  }, []);

  // While the branch is being copied, show each step as the app finishes it.
  useEffect(() => {
    if (busy !== "connecting") return;
    const timer = window.setInterval(() => {
      void setup
        .localApp()
        .then((next) => {
          if (mounted.current && next.state !== "MISSING") setApp(next);
        })
        .catch(() => undefined);
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [busy, setup]);

  const working = busy !== "";
  const steps = app && "steps" in app ? app.steps : [];
  const started = steps.some((step) => step.status !== "NOT_STARTED");
  const checkAgain = (
    <Btn disabled={working} onClick={() => void run("checking", async () => undefined)}>
      Check again
    </Btn>
  );

  return (
    <div className="space-y-3 text-sm">
      {busy === "checking" && !app && (
        <p role="status" className="text-muted-foreground">
          Checking this PC…
        </p>
      )}
      {app?.state === "MISSING" && (
        <>
          <p className="text-muted-foreground">
            The Seramet app isn't answering on this computer. Install it, open this page on that
            same PC, then check again. If the browser asks to access apps on this device, choose
            Allow.
          </p>
          {checkAgain}
        </>
      )}
      {app?.state === "TERMINAL" && (
        <p className="text-muted-foreground">
          This PC was installed as an extra till, not the branch's main PC. Connect the main PC
          instead.
        </p>
      )}
      {app?.state === "OTHER_BRANCH" && (
        <p className="text-muted-foreground">
          This PC is already set up for a different branch, not {branch}. Switch to that branch to
          see it.
        </p>
      )}
      {app?.state === "NOT_CONNECTED" && status && !status.allowed && (
        <BranchActivation
          scope={scope}
          branch={branch}
          onActivated={() => void run("checking", async () => undefined)}
        />
      )}
      {app?.state === "NOT_CONNECTED" && status?.allowed && (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!working && name.trim()) void run("connecting", () => setup.connect(name.trim()));
          }}
        >
          <p className="text-muted-foreground">
            This PC will keep a copy of {branch}'s orders, payments, menu and staff sign-ins. Only
            connect a PC that stays in the branch.
          </p>
          <label className="grid gap-1 font-medium">
            Name for this PC
            <input
              className={inputClass}
              value={name}
              maxLength={60}
              placeholder="Front desk"
              disabled={working}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <Btn type="submit" variant="primary" disabled={working || !name.trim()}>
            Connect to {branch}
          </Btn>
        </form>
      )}
      {app?.state === "STARTED" && busy !== "connecting" && (
        <>
          <p className="text-muted-foreground">Set-up on this PC started but didn't finish.</p>
          <Btn
            variant="primary"
            disabled={working}
            onClick={() => void run("connecting", () => setup.connect(name))}
          >
            Continue set-up
          </Btn>
        </>
      )}
      {busy === "connecting" && (
        <p role="status" className="flex items-center gap-2 font-medium">
          <Loader2 className="h-4 w-4 animate-spin" />
          Setting up this PC. This can take several minutes; keep this page open.
        </p>
      )}
      {app?.state === "READY" && busy !== "connecting" && (
        <p className="font-medium">
          {status?.thisPcId === null
            ? "This PC was disconnected, so its copy no longer updates. To connect it again, uninstall the app, choose to remove its data, then reinstall it."
            : app.complete
              ? "This PC is set up and its copy passed every check."
              : "This PC has its copy, but a check failed. Fix it, then check again."}
        </p>
      )}
      {started && <Steps steps={steps} />}
      {app?.state === "READY" &&
        !app.complete &&
        status?.thisPcId !== null &&
        busy !== "connecting" && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (working || pin.length < 4) return;
              setPin("");
              void run("connecting", () => setup.recheck(userId, pin));
            }}
          >
            <label className="grid gap-1 font-medium">
              Your Seramet PIN
              <input
                className={inputClass}
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={6}
                value={pin}
                disabled={working}
                onChange={(event) => setPin(event.target.value.replace(/\D/g, ""))}
              />
            </label>
            <Btn type="submit" disabled={working || pin.length < 4}>
              Run the checks again
            </Btn>
          </form>
        )}
      {status && status.pcs.length > 0 && busy !== "connecting" && (
        <OfflineSalesSwitch
          setup={setup}
          branch={branch}
          here={app?.state === "READY" && status.thisPcId !== null}
          ready={app?.state === "READY" && app.complete}
        />
      )}
      {message && (
        <p role="alert" className="text-danger">
          {message}
        </p>
      )}
      {!app && !working && checkAgain}
      {status && status.pcs.length > 0 && (
        <div className="space-y-2 border-t border-border pt-3">
          <h4 className="font-semibold">Connected in {branch}</h4>
          {status.pcs.map((pc) => (
            <div key={pc.id} className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-muted-foreground">
                {pc.id === status.thisPcId ? "This PC" : `PC ${pc.hardwareDeviceId.slice(0, 8)}`},{" "}
                {pc.lastSeenAt
                  ? `last seen ${new Date(pc.lastSeenAt).toLocaleString()}`
                  : "not seen yet"}
              </span>
              <Btn
                disabled={working}
                onClick={() => {
                  if (removing !== pc.id) return setRemoving(pc.id);
                  setRemoving(null);
                  void run("other", () => setup.disconnect(pc.id));
                }}
              >
                {removing === pc.id ? "Yes, disconnect it" : "Disconnect"}
              </Btn>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Lets a manager move an approved branch's sales to its PC, and back. Turning on happens on that
 * PC; turning off works from any computer, in case the PC is broken.
 */
function OfflineSalesSwitch({
  setup,
  branch,
  here,
  ready,
}: {
  setup: BranchPcSetup;
  branch: string;
  here: boolean;
  ready: boolean;
}) {
  const [sales, setSales] = useState<OfflineSales | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<"" | "off" | "forced">("");
  const [message, setMessage] = useState("");
  const state = sales?.state;
  const moving = state === "STARTING" || state === "STOPPING";

  const run = async (work: () => Promise<OfflineSales>) => {
    setBusy(true);
    setMessage("");
    setConfirming("");
    try {
      setSales(await work());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "That didn't work. Try again.");
    }
    setBusy(false);
  };

  useEffect(() => {
    let current = true;
    const look = () =>
      setup
        .offlineSales()
        .then((next) => current && setSales(next))
        .catch((error: Error) => current && setMessage(error.message));
    void look();
    if (!moving) return () => void (current = false);
    const timer = window.setInterval(() => void look(), 3_000);
    return () => {
      current = false;
      window.clearInterval(timer);
    };
  }, [setup, moving]);

  // Tell this till at once how the branch sells now. Its own check can be a minute away, and until
  // then it would neither ask for the PIN nor sell through the PC.
  const hubScope = useHubScope();
  useEffect(() => {
    if (state !== "ON" && state !== "OFF") return;
    const hub = hubClient();
    const sellsThroughPc = isHubMode(hub.current(hubScope)?.mode ?? "CLOUD_ONLY");
    if (sellsThroughPc !== (state === "ON"))
      void hub.resolve(hubScope, { force: true }).catch(() => undefined);
  }, [state, hubScope]);

  if (!here && !message && (!sales || state === "OFF" || state === "NOT_ACCEPTED")) return null;
  const pc = here ? "this PC" : "its main PC";
  return (
    <section aria-label="Offline sales" className="space-y-2 border-t border-border pt-3">
      <h4 className="font-semibold">Offline sales</h4>
      {sales && !sales.approved && state === "OFF" && (
        <p className="text-muted-foreground">
          Off. Seramet hasn't approved offline sales for {branch} yet, so selling needs the
          internet.
        </p>
      )}
      {here && sales?.approved && (state === "OFF" || state === "NOT_ACCEPTED") && (
        <>
          <p className="text-muted-foreground">
            {state === "NOT_ACCEPTED"
              ? "This PC didn't take over in time, so the branch still sells online. Install the latest Seramet app on it, then try again."
              : `Off. When on, ${branch} sells cash through this PC, with or without internet, and this PC must stay on. The sales reach Seramet online when the internet is back.`}
          </p>
          <Btn
            variant="primary"
            disabled={busy || !ready}
            onClick={() => void run(() => setup.setOfflineSales("on"))}
          >
            Turn on offline sales
          </Btn>
        </>
      )}
      {state === "STARTING" && (
        <p role="status" className="flex items-center gap-2 font-medium">
          <Loader2 className="h-4 w-4 animate-spin" />
          Moving sales to {pc}. The branch keeps selling online until it's ready.
        </p>
      )}
      {state === "ON" && (
        <>
          <p className="font-medium">
            On. {branch} sells through {pc}.
          </p>
          <p className="text-muted-foreground">
            Turn it off before the daily close, which needs the branch to be selling online.
          </p>
          {confirming !== "off" ? (
            <Btn disabled={busy} onClick={() => setConfirming("off")}>
              Turn off offline sales
            </Btn>
          ) : (
            <Btn disabled={busy} onClick={() => void run(() => setup.setOfflineSales("off"))}>
              Yes, go back to selling online
            </Btn>
          )}
        </>
      )}
      {state === "STOPPING" && (
        <>
          <p role="status" className="flex items-center gap-2 font-medium">
            <Loader2 className="h-4 w-4 animate-spin" />
            Sending the last sales before going back online. Keep {pc} on and connected.
          </p>
          {confirming !== "forced" ? (
            <Btn disabled={busy} onClick={() => setConfirming("forced")}>
              The PC is broken or lost
            </Btn>
          ) : (
            <>
              <p className="text-muted-foreground">
                The branch sells online straight away. Sales still on that PC won't be added by
                themselves; a manager must review them if it comes back.
              </p>
              <Btn
                disabled={busy}
                onClick={() => void run(() => setup.setOfflineSales("off", true))}
              >
                Stop without that PC
              </Btn>
            </>
          )}
        </>
      )}
      {sales && sales.heldForReview > 0 && (
        <p role="alert" className="text-danger">
          {sales.heldForReview === 1
            ? "1 sale from the PC needs a manager's review before it counts."
            : `${sales.heldForReview} sales from the PC need a manager's review before they count.`}
        </p>
      )}
      {message && (
        <p role="alert" className="text-danger">
          {message}
        </p>
      )}
    </section>
  );
}

function Steps({ steps }: { steps: SetupStep[] }) {
  return (
    <ul className="space-y-2" aria-label="Set-up steps">
      {steps.map((step) => {
        const problem = step.status === "FAILED" || step.status === "WARNING";
        const Icon = problem ? AlertTriangle : step.status === "PASSED" ? CheckCircle2 : Circle;
        return (
          <li key={step.step} className="flex gap-2">
            <Icon
              className={`mt-0.5 h-4 w-4 shrink-0 ${problem ? "text-warning" : step.status === "PASSED" ? "text-success" : "text-muted-foreground"}`}
              aria-hidden="true"
            />
            <span>
              {stepLabels[step.step] ?? step.step}
              <span className="sr-only">
                {step.status === "PASSED" ? ": done" : problem ? ": needs attention" : ": waiting"}
              </span>
              {problem && <span className="block text-muted-foreground">{step.detail}</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
