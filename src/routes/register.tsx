import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { AuthShell, authButtonClass, authInputClass } from "@/components/auth/AuthShell";
import {
  authMutation,
  authStatus,
  enterRestaurant,
  hasInteractiveSignIn,
  markInteractiveSignIn,
  type AuthRestaurant,
} from "@/lib/auth-client";
import {
  registrationSessionDestination,
  type RegistrationSessionPhase,
} from "@/lib/registration-session";

export const Route = createFileRoute("/register")({ component: RegisterPage });

type Stage = "CHECKING" | "ACCOUNT" | "VERIFY" | "RESTAURANT" | "CHOOSE_RESTAURANT" | "ERROR";
const sessionCheckFailure =
  "We could not confirm your session. Try again without creating another account.";

function RegisterPage() {
  const [stage, setStage] = useState<Stage>("CHECKING");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [restaurants, setRestaurants] = useState<AuthRestaurant[]>([]);
  const [accountName, setAccountName] = useState<string>();
  const formRef = useRef<HTMLFormElement>(null);
  const submissionPending = useRef(false);
  const sessionCheck = useRef(0);
  const verificationPending = useRef(false);
  const idempotencyKey = useRef<string | undefined>(undefined);
  idempotencyKey.current ??= crypto.randomUUID();

  const checkSession = useCallback(async (phase?: RegistrationSessionPhase, background = false) => {
    if (background && submissionPending.current) return;
    const requestId = ++sessionCheck.current;
    const effectivePhase =
      phase ?? (verificationPending.current ? "VERIFICATION_PENDING" : "INITIAL");
    // Keep native autofill and unfinished form values mounted on a return to the tab.
    if (!background) {
      setStage("CHECKING");
      setMessage(undefined);
    }
    try {
      const status = await authStatus();
      if (requestId !== sessionCheck.current) return;
      setMessage((current) => (current === sessionCheckFailure ? undefined : current));
      const destination = registrationSessionDestination(status, effectivePhase);
      if (destination.kind === "SIGN_IN") {
        window.location.assign("/login?account=1");
        return;
      }
      if (destination.kind === "ENTER_RESTAURANT") {
        if (!hasInteractiveSignIn()) {
          window.location.assign("/login?account=1");
          return;
        }
        enterRestaurant(status.restaurants[0]!);
        return;
      }
      if (destination.kind === "VERIFY") {
        setRestaurants([]);
        setStage("VERIFY");
        return;
      }
      if (status.authenticated) {
        verificationPending.current = false;
        setAccountName(status.identity?.displayName ?? undefined);
      }
      if (destination.kind === "CHOOSE_RESTAURANT") {
        setRestaurants(status.restaurants);
      } else {
        setRestaurants([]);
      }
      setStage(destination.kind);
    } catch {
      if (requestId !== sessionCheck.current) return;
      if (!background || !formRef.current) setStage("ERROR");
      setMessage(sessionCheckFailure);
    }
  }, []);

  useEffect(() => {
    void checkSession();
    const onFocus = () => {
      if (document.visibilityState === "visible") void checkSession(undefined, true);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void checkSession(undefined, true);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void checkSession(undefined, true);
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      sessionCheck.current += 1;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [checkSession]);

  const createAccount = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submissionPending.current) return;
    submissionPending.current = true;
    sessionCheck.current += 1;
    setBusy(true);
    setMessage(undefined);
    const data = new FormData(event.currentTarget);
    try {
      const result = await authMutation("signup", {
        name: String(data.get("name")),
        email: String(data.get("email")),
        password: String(data.get("password")),
      });
      if (result.authenticated) {
        markInteractiveSignIn();
        await checkSession();
      } else {
        verificationPending.current = true;
        setStage("VERIFY");
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Account creation failed");
    } finally {
      submissionPending.current = false;
      setBusy(false);
    }
  };

  const createRestaurant = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submissionPending.current) return;
    submissionPending.current = true;
    sessionCheck.current += 1;
    setBusy(true);
    setMessage(undefined);
    const data = new FormData(event.currentTarget);
    const tradingName = String(data.get("tradingName")).trim();
    const slug = String(data.get("slug")).trim();
    try {
      const response = await fetch("/api/seramet/public/register", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: idempotencyKey.current,
          administratorName: String(data.get("administratorName")),
          ...(slug ? { slug } : {}),
          legalName: String(data.get("legalName")).trim() || tradingName,
          tradingName,
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        message?: string;
        organisation?: { tenantId: string; nextPath: string };
      };
      if (!response.ok || !payload.organisation) {
        throw new Error(payload.message ?? "Restaurant creation failed");
      }
      enterRestaurant(payload.organisation.tenantId, payload.organisation.nextPath);
    } catch (error) {
      setMessage(
        error instanceof TypeError
          ? "Seramet could not be reached. Check your connection and try again."
          : error instanceof Error
            ? error.message
            : "Restaurant creation failed",
      );
    } finally {
      submissionPending.current = false;
      setBusy(false);
    }
  };

  if (stage === "CHECKING") {
    return (
      <AuthShell title="Checking your account" subtitle="One moment..." footer={<span />}>
        <div className="flex justify-center py-8">
          <Loader2 className="h-5 w-5 animate-spin text-primary" />
        </div>
      </AuthShell>
    );
  }

  if (stage === "ERROR") {
    return (
      <AuthShell
        title="We couldn't check your account"
        subtitle="Your account may already exist."
        footer={<span />}
      >
        <div role="alert" className="rounded-md bg-danger-soft px-3 py-3 text-sm text-danger">
          {message}
        </div>
        <button
          className={`${authButtonClass} mt-4`}
          type="button"
          onClick={() => void checkSession()}
        >
          Try checking again
        </button>
        <a href="/login?account=1" className="mt-4 block text-center font-semibold text-primary">
          Sign in with an existing account
        </a>
      </AuthShell>
    );
  }

  if (stage === "VERIFY") {
    return (
      <AuthShell
        title="Verify your email"
        subtitle="Confirm your email, then sign in."
        footer={
          <a href="/login?account=1" className="font-semibold text-primary">
            Return to sign in
          </a>
        }
      >
        <button
          className={`${authButtonClass} mt-4`}
          type="button"
          onClick={() => void checkSession("VERIFICATION_CONFIRMED")}
        >
          I've verified my email
        </button>
      </AuthShell>
    );
  }

  if (stage === "CHOOSE_RESTAURANT") {
    return (
      <AuthShell title="Choose your restaurant" subtitle="Choose a restaurant." footer={<span />}>
        <div className="space-y-2">
          {restaurants.map((restaurant) => (
            <button
              key={restaurant.tenantId}
              type="button"
              className="w-full rounded-md border border-border px-3 py-3 text-left text-sm font-semibold hover:bg-accent/50"
              onClick={() => enterRestaurant(restaurant)}
            >
              {restaurant.name}
            </button>
          ))}
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title={stage === "ACCOUNT" ? "Create your account" : "What is your business name?"}
      subtitle={
        stage === "ACCOUNT" ? "You'll be the owner." : "Location and opening hours come next."
      }
      footer={
        <>
          Already registered?{" "}
          <a href="/login?account=1" className="font-semibold text-primary">
            Sign in
          </a>
        </>
      }
    >
      <form
        key={stage}
        ref={formRef}
        onSubmit={stage === "ACCOUNT" ? createAccount : createRestaurant}
        className="space-y-4"
      >
        <label className="block text-sm font-medium">
          Your name
          <input
            name={stage === "ACCOUNT" ? "name" : "administratorName"}
            defaultValue={stage === "RESTAURANT" ? accountName : undefined}
            className={authInputClass}
            required
            minLength={2}
            maxLength={100}
            autoComplete="name"
          />
        </label>
        {stage === "ACCOUNT" ? (
          <>
            <label className="block text-sm font-medium">
              Email
              <input
                name="email"
                className={authInputClass}
                type="email"
                required
                maxLength={254}
                autoComplete="email"
              />
            </label>
            <label className="block text-sm font-medium">
              Password
              <input
                name="password"
                className={authInputClass}
                type="password"
                required
                minLength={10}
                maxLength={200}
                autoComplete="new-password"
              />
            </label>
          </>
        ) : (
          <>
            <label className="block text-sm font-medium">
              Restaurant name
              <input
                name="tradingName"
                className={authInputClass}
                required
                minLength={2}
                maxLength={120}
              />
            </label>
            <label className="block text-sm font-medium">
              Legal business name{" "}
              <span className="font-normal text-muted-foreground">(optional)</span>
              <input name="legalName" className={authInputClass} maxLength={160} />
            </label>
            <label className="block text-sm font-medium">
              Public URL name <span className="font-normal text-muted-foreground">(optional)</span>
              <input
                name="slug"
                className={authInputClass}
                maxLength={500}
                placeholder="your-restaurant"
                aria-describedby="public-url-help"
                autoCapitalize="none"
                autoCorrect="off"
              />
              <span
                id="public-url-help"
                className="mt-1.5 block text-xs font-normal leading-5 text-muted-foreground"
              >
                Your online menu link. Leave blank to use the restaurant name.
              </span>
            </label>
            <p className="rounded-md border border-border px-3 py-2 text-xs leading-5 text-muted-foreground">
              Opening another location of a restaurant that already uses Seramet? Don't create a new
              restaurant here. Sign in to that restaurant and add a branch under Setup, then
              Branches, so both locations share one menu, staff list and reports.
            </p>
          </>
        )}
        {message && (
          <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
            {message}
          </p>
        )}
        <button className={authButtonClass} type="submit" disabled={busy}>
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {stage === "ACCOUNT" ? "Create account" : "Continue to location"}
        </button>
      </form>
    </AuthShell>
  );
}
