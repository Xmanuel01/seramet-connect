import { useEffect, useState, type FormEvent } from "react";
import { authButtonClass, authInputClass } from "@/components/auth/AuthShell";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { authMutation, changeOwnPin, signInKind } from "@/lib/auth-client";

const pinPattern = /^\d{4}(\d{2})?$/;

/** The signed-in person changes their own password, or their PIN if that is how they signed in. */
export function ChangePasswordDialog({
  open,
  onOpenChange,
  onSignOut,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSignOut: () => void;
}) {
  const [kind, setKind] = useState<"PASSWORD" | "PIN">();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  useEffect(() => {
    if (!open) return;
    let active = true;
    setKind(undefined);
    setCurrent("");
    setNext("");
    setConfirmation("");
    setError("");
    setDone("");
    signInKind()
      .then((value) => active && setKind(value))
      .catch(() => active && setError("Couldn't check how you signed in. Check your connection."));
    return () => {
      active = false;
    };
  }, [open]);

  const pin = kind === "PIN";
  const word = pin ? "PIN" : "password";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (pin && ![current, next].every((value) => pinPattern.test(value)))
      return setError("A PIN is 4 or 6 digits.");
    if (!pin && next.length < 10) return setError("Use at least 10 characters.");
    if (next !== confirmation) return setError(`The new ${word}s don't match.`);
    setBusy(true);
    setError("");
    try {
      if (pin) {
        await changeOwnPin({ currentPin: current, pin: next, pinConfirmation: confirmation });
        setDone("PIN changed. Sign in again with your new PIN.");
      } else {
        const result = await authMutation("change-password", {
          currentPassword: current,
          newPassword: next,
        });
        setDone(
          result.signedOutElsewhere
            ? "Password changed. Your other devices were signed out."
            : "Password changed, but we couldn't confirm your other devices were signed out.",
        );
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : `Your ${word} was not changed.`);
    } finally {
      setBusy(false);
      setCurrent("");
    }
  }

  function close() {
    // A changed PIN ends every PIN session, this one included.
    if (done && pin) onSignOut();
    else onOpenChange(false);
  }

  const field = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    autoComplete: string,
  ) => (
    <label className="block text-sm font-medium">
      {label}
      <input
        className={authInputClass}
        type="password"
        required
        autoComplete={autoComplete}
        maxLength={pin ? 6 : 200}
        {...(pin ? { inputMode: "numeric" as const } : {})}
        value={value}
        disabled={busy}
        onChange={(event) =>
          onChange(pin ? event.target.value.replace(/\D/g, "") : event.target.value)
        }
      />
    </label>
  );

  return (
    <Dialog open={open} onOpenChange={(value) => !value && !busy && close()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{kind ? `Change ${word}` : "Change password or PIN"}</DialogTitle>
          <DialogDescription className={kind && !done ? undefined : "sr-only"}>
            {pin ? "You will sign in again afterwards." : "At least 10 characters."}
          </DialogDescription>
        </DialogHeader>
        {done ? (
          <>
            <p role="status" className="text-sm">
              {done}
            </p>
            <button type="button" className={authButtonClass} onClick={close}>
              {pin ? "Sign in" : "Done"}
            </button>
          </>
        ) : (
          <form className="space-y-4" onSubmit={(event) => void submit(event)}>
            {kind && (
              <>
                {field(`Current ${word}`, current, setCurrent, "current-password")}
                {field(`New ${word}`, next, setNext, "new-password")}
                {field(`Repeat new ${word}`, confirmation, setConfirmation, "new-password")}
              </>
            )}
            {!kind && !error && (
              <p role="status" className="text-sm text-muted-foreground">
                Loading...
              </p>
            )}
            {error && (
              <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
                {error}
              </p>
            )}
            {kind && (
              <button type="submit" className={authButtonClass} disabled={busy}>
                {busy ? "Saving..." : `Change ${word}`}
              </button>
            )}
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
