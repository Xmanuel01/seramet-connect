import { useState, type FormEvent } from "react";
import { Server, WifiOff } from "lucide-react";

/**
 * Opening Seramet on a hub till without internet after the browser was restarted (for example
 * after a power cut). The person who last signed in on this till confirms with their Seramet PIN,
 * which the branch hub checks; anyone else signs in once the internet is back.
 */
export function OfflineHubStart({
  name,
  signIn,
}: {
  name: string;
  signIn: (pin: string) => Promise<void>;
}) {
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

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
    } catch (error) {
      setPin("");
      setMessage(error instanceof Error ? error.message : "The branch hub refused the sign-in.");
      setBusy(false);
    }
  };

  return (
    <main className="grid min-h-screen place-items-center bg-background p-6 text-foreground">
      <form
        onSubmit={(event) => void submit(event)}
        className="w-full max-w-sm rounded-lg border border-border bg-card p-5 shadow-sm"
      >
        <h1 className="flex items-center gap-2 text-base font-semibold">
          <WifiOff className="h-4 w-4 text-warning" />
          No internet: selling through the branch hub
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {name}, enter your Seramet PIN to open the POS. Anyone else can sign in once the internet
          is back.
        </p>
        <label className="mt-4 grid gap-1 text-[12px] font-semibold text-muted-foreground">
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
            className="h-10 w-full rounded-md border border-border bg-background px-3 text-center text-[18px] tracking-[0.4em] text-foreground outline-none focus:border-primary"
            aria-describedby="offline-hub-start-message"
          />
        </label>
        <p
          id="offline-hub-start-message"
          role="status"
          aria-live="polite"
          className="mt-2 min-h-[18px] text-[12px] text-danger"
        >
          {message}
        </p>
        <button
          type="submit"
          disabled={busy || pin.length < 4}
          className="mt-2 inline-flex h-10 w-full items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-60"
        >
          <Server className="h-4 w-4" />
          {busy ? "Checking with the hub…" : "Open the POS"}
        </button>
      </form>
    </main>
  );
}
