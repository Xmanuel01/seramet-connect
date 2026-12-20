import { useEffect, useState, type FormEvent } from "react";
import { Server } from "lucide-react";
import { Btn } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useHubExecution } from "@/hooks/use-hub-execution";
import { isHubMode } from "@/lib/hybrid-hub-client";

const inputClass =
  "h-10 w-full rounded-md border border-border bg-background px-3 text-center text-[18px] tracking-[0.4em] text-foreground outline-none focus:border-primary";

/**
 * Shown when this branch sells through its hub and the hub needs this person's PIN (no hub
 * session yet, or the hub ended it after its idle limit). Same Seramet PIN as the till sign-in;
 * the hub checks it against the cloud's own PIN record, offline too.
 */
export function HubSignInDialog() {
  const { execution, signInRequired, signIn } = useHubExecution();
  const open = Boolean(signInRequired && execution && isHubMode(execution.mode));
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (!open) {
      setPin("");
      setMessage("");
    }
  }, [open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!/^\d{4,6}$/.test(pin)) {
      setMessage("Enter your 4 or 6 digit PIN.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      await signIn(pin);
      setPin("");
      window.dispatchEvent(new Event("seramet:refresh"));
    } catch (error) {
      setPin("");
      setMessage(error instanceof Error ? error.message : "The branch hub refused the sign-in.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open}>
      <DialogContent
        className="max-w-[380px] border-border bg-card [&>button]:hidden"
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Server className="h-5 w-5 text-primary" />
            Sign in to the branch hub
          </DialogTitle>
          <DialogDescription>
            This branch is selling through its hub
            {execution?.mode === "HYBRID_DISCONNECTED"
              ? ", which keeps working without internet"
              : ""}
            . Enter your Seramet PIN to continue.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="grid gap-3">
          <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
            PIN
            <input
              autoFocus
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={6}
              value={pin}
              disabled={busy}
              onChange={(event) => setPin(event.target.value.replace(/\D/g, ""))}
              className={inputClass}
              aria-describedby="hub-sign-in-message"
            />
          </label>
          <p
            id="hub-sign-in-message"
            role="status"
            aria-live="polite"
            className="min-h-[18px] text-[12px] text-danger"
          >
            {message}
          </p>
          <div className="flex justify-end border-t border-border pt-4">
            <Btn type="submit" variant="primary" disabled={busy || pin.length < 4}>
              {busy ? "Signing in…" : "Sign in"}
            </Btn>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
