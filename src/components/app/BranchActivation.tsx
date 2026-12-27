import { useEffect, useState } from "react";
import { Btn } from "@/components/app/ui";
import { readActivation, sendActivationCode, confirmActivation } from "@/lib/branch-activation";
import type { ActivationState } from "@/lib/branch-activation";

/** Activates the selected branch with the code emailed to the restaurant. */
export function BranchActivation({
  scope,
  branch,
  onActivated,
}: {
  scope: { tenantId: string; branchId: string };
  branch: string;
  onActivated?: () => void;
}) {
  const { tenantId, branchId } = scope;
  const [state, setState] = useState<ActivationState | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let current = true;
    setState(null);
    setBusy(true);
    readActivation({ tenantId, branchId })
      .then((next) => current && setState(next))
      .catch((error: Error) => current && setMessage(error.message))
      .finally(() => current && setBusy(false));
    return () => {
      current = false;
    };
  }, [tenantId, branchId]);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setMessage("");
    try {
      await work();
      const next = await readActivation({ tenantId, branchId });
      setState(next);
      if (next.activated) onActivated?.();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "That didn't work. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-sm">
      {!state && busy && (
        <p role="status" className="text-muted-foreground">
          Checking {branch}…
        </p>
      )}
      {state?.activated && (
        <p className="font-medium">
          {branch} is active. You can connect its main PC from Download Windows app.
        </p>
      )}
      {state && !state.activated && !state.onboarded && (
        <p className="text-muted-foreground">Finish setting up the restaurant first.</p>
      )}
      {state && !state.activated && state.onboarded && (
        <>
          <p className="text-muted-foreground">
            {state.codeSentTo
              ? `Enter the code we emailed to ${state.codeSentTo}.`
              : state.email
                ? `We'll email an activation code to ${state.email}.`
                : "Add the restaurant's email in Business details to get an activation code."}
          </p>
          {state.codeSentTo && (
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (!busy && code.trim()) void run(() => confirmActivation(scope, code));
              }}
            >
              <label className="grid gap-1 font-medium">
                Activation code
                <input
                  className="h-10 w-44 rounded-md border border-border bg-background px-3 text-sm uppercase tracking-widest text-foreground outline-none focus:border-primary"
                  value={code}
                  maxLength={12}
                  autoComplete="one-time-code"
                  disabled={busy}
                  onChange={(event) => setCode(event.target.value)}
                />
              </label>
              <Btn type="submit" variant="primary" disabled={busy || !code.trim()}>
                Activate {branch}
              </Btn>
            </form>
          )}
          {state.email && (
            <Btn disabled={busy} onClick={() => void run(() => sendActivationCode(scope))}>
              {state.codeSentTo ? "Send a new code" : "Email me the code"}
            </Btn>
          )}
        </>
      )}
      {message && (
        <p role="alert" className="text-danger">
          {message}
        </p>
      )}
    </div>
  );
}
