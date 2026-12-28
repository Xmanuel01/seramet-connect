import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { AuthShell, authButtonClass, authInputClass } from "@/components/auth/AuthShell";
import { authMutation } from "@/lib/auth-client";

export const Route = createFileRoute("/reset-password")({
  head: () => ({
    meta: [{ title: "Reset password - Seramet" }, { name: "robots", content: "noindex" }],
  }),
  component: ResetPasswordPage,
});

/** Without an emailed link: ask for one. Opened from the link: choose the new password. */
function ResetPasswordPage() {
  const [ready, setReady] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  useEffect(() => {
    // The link's one-time token is after the #, so it never reaches the server's logs. Take it
    // out of the address at once, so it isn't left in the browser's history either.
    const link = new URLSearchParams(window.location.hash.slice(1));
    if (window.location.hash)
      window.history.replaceState(window.history.state, "", window.location.pathname);
    if (link.get("access_token")) setToken(link.get("access_token")!);
    else if (link.get("error"))
      setError("This link has expired or was already used. Ask for a new one.");
    setReady(true);
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    setError("");
    if (token && data.get("password") !== data.get("confirmation"))
      return setError("The passwords don't match.");
    setBusy(true);
    try {
      if (token) {
        await authMutation("reset-password", { token, newPassword: String(data.get("password")) });
        setDone("Password changed. Sign in with your new password.");
      } else {
        await authMutation("forgot-password", { email: String(data.get("email")) });
        setDone("If that email has an account, a link is on its way. Check spam too.");
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That didn't work. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title={token ? "Choose a new password" : "Reset your password"}
      {...(token || done ? {} : { subtitle: "We'll email you a link." })}
      footer={
        <a href="/login?account=1" className="font-semibold text-primary">
          Back to sign in
        </a>
      }
    >
      {done ? (
        <p role="status" className="text-sm">
          {done}
        </p>
      ) : (
        <form className="space-y-4" onSubmit={(event) => void submit(event)}>
          {token ? (
            <>
              <label key="password" className="block text-sm font-medium">
                New password
                <input
                  className={authInputClass}
                  type="password"
                  name="password"
                  autoComplete="new-password"
                  required
                  minLength={10}
                  maxLength={200}
                />
              </label>
              <label className="block text-sm font-medium">
                Repeat new password
                <input
                  className={authInputClass}
                  type="password"
                  name="confirmation"
                  autoComplete="new-password"
                  required
                  maxLength={200}
                />
              </label>
            </>
          ) : (
            <label key="email" className="block text-sm font-medium">
              Email
              <input
                className={authInputClass}
                type="email"
                name="email"
                autoComplete="email"
                required
                maxLength={254}
              />
            </label>
          )}
          {error && (
            <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
              {error}
            </p>
          )}
          <button className={authButtonClass} type="submit" disabled={busy || !ready}>
            {busy ? "Please wait..." : token ? "Change password" : "Email me a link"}
          </button>
        </form>
      )}
    </AuthShell>
  );
}
