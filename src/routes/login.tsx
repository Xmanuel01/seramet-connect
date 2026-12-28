import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { ArrowRight, Loader2 } from "lucide-react";
import { AuthShell, authButtonClass, authInputClass } from "@/components/auth/AuthShell";
import {
  authMutation,
  authStatus,
  enterRestaurant,
  markInteractiveSignIn,
  type AuthRestaurant,
} from "@/lib/auth-client";

export const Route = createFileRoute("/login")({
  head: () => ({ meta: [{ title: "Administrator sign in - Seramet" }] }),
  beforeLoad: ({ location }) => {
    if (new URLSearchParams(location.searchStr).get("account") !== "1") {
      throw redirect({ to: "/pos-login", replace: true });
    }
  },
  component: LoginPage,
});

function LoginPage() {
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [restaurants, setRestaurants] = useState<AuthRestaurant[]>([]);

  useEffect(() => setReady(true), []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setMessage(undefined);
    try {
      await authMutation("login", {
        email: String(data.get("email")),
        password: String(data.get("password")),
      });
      const status = await authStatus();
      if (!status.authenticated) {
        throw new Error("We could not confirm your sign-in. Please try again.");
      }
      if (!status.restaurants.length) {
        markInteractiveSignIn();
        window.location.assign("/register");
        return;
      }
      if (status.restaurants.length === 1) {
        markInteractiveSignIn();
        void enterRestaurant(
          status.restaurants[0]!,
          new URLSearchParams(window.location.search).get("next") === "attendance"
            ? "/attendance"
            : undefined,
        );
        return;
      }
      setRestaurants(status.restaurants);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Login failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell
      title="Administrator sign in"
      subtitle="Sign in to your restaurant."
      footer={
        <>
          <div>
            New to Seramet?{" "}
            <Link to="/register" className="font-semibold text-primary">
              Create a restaurant
            </Link>
          </div>
          <Link to="/pos-login" className="mt-3 inline-block font-semibold text-primary">
            Back to employee sign in
          </Link>
        </>
      }
    >
      {restaurants.length ? (
        <div className="space-y-2">
          <p className="mb-3 text-sm font-medium">Choose a restaurant</p>
          {restaurants.map((restaurant) => (
            <button
              key={restaurant.tenantId}
              type="button"
              onClick={() => {
                markInteractiveSignIn();
                void enterRestaurant(
                  restaurant,
                  new URLSearchParams(window.location.search).get("next") === "attendance"
                    ? "/attendance"
                    : undefined,
                );
              }}
              className="flex w-full items-center justify-between rounded-md border border-border px-3 py-3 text-left text-sm transition hover:border-primary hover:bg-accent/50"
            >
              <span className="font-semibold">{restaurant.name}</span>
              <ArrowRight className="h-4 w-4 text-muted-foreground" />
            </button>
          ))}
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <label className="block text-sm font-medium">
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
          <label className="block text-sm font-medium">
            Password
            <input
              className={authInputClass}
              type="password"
              name="password"
              autoComplete="current-password"
              required
              minLength={10}
              maxLength={200}
            />
          </label>
          <Link to="/reset-password" className="inline-block text-sm font-semibold text-primary">
            Forgot password?
          </Link>
          {message && (
            <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
              {message}
            </p>
          )}
          <button className={authButtonClass} type="submit" disabled={busy || !ready}>
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Sign in
          </button>
        </form>
      )}
    </AuthShell>
  );
}
