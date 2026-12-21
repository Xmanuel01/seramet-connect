import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useBrandStatusBar } from "@/lib/status-bar";
import { createFileRoute } from "@tanstack/react-router";
import { Delete, RefreshCcw, Wifi, WifiOff } from "lucide-react";
import { InstallSeramet } from "@/components/app/InstallSeramet";
import { Logo } from "@/components/app/Logo";
import { StartupScreen } from "@/components/auth/StartupScreen";
import {
  deviceStartup,
  employeePinLogin,
  markInteractiveSignIn,
  clearInteractiveSignIn,
  type DeviceStartup,
} from "@/lib/auth-client";
import { pinAfterIdentityChange, shouldCapturePinKeyboardEvent } from "@/lib/pos-login-input";

export const Route = createFileRoute("/pos-login")({
  head: () => ({ meta: [{ title: "Seramet" }] }),
  component: PosLoginPage,
});

function PosLoginPage() {
  const [startup, setStartup] = useState<DeviceStartup>();
  const [startupPending, setStartupPending] = useState(true);
  const [startupSettled, setStartupSettled] = useState(false);
  const startupRequest = useRef<AbortController | null>(null);
  useBrandStatusBar();
  const [identifier, setIdentifier] = useState("");
  const [pin, setPin] = useState("");
  const [mustChangePin, setMustChangePin] = useState(false);
  const [newPinLength, setNewPinLength] = useState<4 | 6 | undefined>(undefined);
  const [replacementPin, setReplacementPin] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [online, setOnline] = useState(() => navigator.onLine);
  const identifierRef = useRef<HTMLInputElement>(null);
  const administratorLinkRef = useRef<HTMLAnchorElement>(null);
  const deviceContextRef = useRef("");
  const submittingRef = useRef(false);
  const deviceReady = startup?.state === "ACTIVE" && Boolean(startup.device) && !startupPending;
  // A device that isn't a till doesn't know the business yet, so it can't know the PIN
  // length. It accepts either supported length and lets the server check the PIN.
  const anyDevice = !startupPending && startup?.state === "UNREGISTERED";
  const pinLengths = startup?.policy?.pinLength ? [startup.policy.pinLength] : [4, 6];
  const requiredLength = Math.max(...pinLengths);
  const pinComplete = pinLengths.includes(pin.length);
  const pinLengthLabel = pinLengths.join(" or ");
  const replacementLength = newPinLength ?? requiredLength;
  const entryDisabled =
    busy || startupPending || (!deviceReady && (!online || startup?.state !== "UNREGISTERED"));
  const connectionVerified = online && Boolean(startup);

  const load = useCallback(async () => {
    if (startupRequest.current) return;
    const controller = new AbortController();
    startupRequest.current = controller;
    setStartupPending(true);
    setStartup(undefined);
    setPin("");
    setMustChangePin(false);
    setReplacementPin("");
    setConfirmation("");
    setMessage("");
    try {
      const result = await deviceStartup(controller.signal);
      if (controller.signal.aborted || startupRequest.current !== controller) return;
      const nextDeviceContext = `${result.device?.id ?? result.state}:${result.policy?.pinLength ?? ""}`;
      if (deviceContextRef.current && deviceContextRef.current !== nextDeviceContext) {
        setPin("");
        setMustChangePin(false);
        setReplacementPin("");
        setConfirmation("");
      }
      deviceContextRef.current = nextDeviceContext;
      setStartup(result);
      if (result.state !== "ACTIVE" && result.state !== "UNREGISTERED")
        setMessage(deviceMessage(result.state));
    } catch {
      if (!controller.signal.aborted && startupRequest.current === controller)
        setMessage("Cannot connect. Try again.");
    } finally {
      if (startupRequest.current === controller) {
        startupRequest.current = null;
        if (!controller.signal.aborted) {
          setStartupPending(false);
          setStartupSettled(true);
        }
      }
    }
  }, []);

  const appendDigit = useCallback(
    (digit: string) => {
      if (entryDisabled) return;
      setMessage("");
      setPin((current) => (current.length < requiredLength ? `${current}${digit}` : current));
    },
    [entryDisabled, requiredLength],
  );

  const submit = useCallback(async () => {
    if (submittingRef.current || entryDisabled) return;
    if (!deviceReady && !anyDevice) return;
    if (!identifier.trim()) {
      setMessage("Enter your email or employee code.");
      identifierRef.current?.focus();
      return;
    }
    if (!pinComplete) {
      setMessage(`Enter your ${pinLengthLabel}-digit PIN.`);
      return;
    }
    if (!online) {
      setMessage("Employee sign-in requires a secure server connection.");
      return;
    }
    submittingRef.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await employeePinLogin(identifier, pin);
      if (result.mustChangePin) {
        clearInteractiveSignIn();
        setNewPinLength(result.pinLength);
        setMustChangePin(true);
        return;
      }
      if (result.employee?.tenantId)
        window.localStorage.setItem("seramet.session.tenant-id", result.employee.tenantId);
      markInteractiveSignIn();
      window.location.assign(result.nextPath ?? "/pos");
    } catch (error) {
      setPin("");
      setMessage(error instanceof Error ? error.message : "Employee sign-in failed");
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  }, [anyDevice, deviceReady, entryDisabled, identifier, online, pin, pinComplete, pinLengthLabel]);

  useEffect(() => {
    void load();
    const connected = () => setOnline(true);
    const disconnected = () => setOnline(false);
    window.addEventListener("online", connected);
    window.addEventListener("offline", disconnected);
    return () => {
      startupRequest.current?.abort();
      startupRequest.current = null;
      window.removeEventListener("online", connected);
      window.removeEventListener("offline", disconnected);
    };
  }, [load]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (entryDisabled || mustChangePin) return;
      if (!shouldCapturePinKeyboardEvent(event.target)) return;
      if (/^\d$/.test(event.key)) appendDigit(event.key);
      if (event.key === "Backspace") setPin((current) => current.slice(0, -1));
      if (event.key === "Escape") setPin("");
      if (event.key === "Enter" && pinComplete) {
        event.preventDefault();
        void submit();
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [appendDigit, entryDisabled, mustChangePin, pinComplete, submit]);

  const maskedPin = useMemo(
    () => Array.from({ length: requiredLength }, (_, index) => index < pin.length),
    [pin.length, requiredLength],
  );

  const tenantName = startup?.device?.tenantName.trim() ?? "";
  const branchName = startup?.device?.branchName.trim() ?? "";
  const showTenantName =
    Boolean(tenantName) &&
    tenantName.localeCompare(branchName, undefined, { sensitivity: "base" }) !== 0;

  if (!startupSettled) return <StartupScreen />;

  if (mustChangePin)
    return (
      <ScreenMessage title="Replace temporary PIN" detail="Choose a new PIN.">
        <form
          className="mt-5 grid gap-4 text-left"
          onSubmit={(event) => {
            event.preventDefault();
            if (submittingRef.current) return;
            submittingRef.current = true;
            setBusy(true);
            setMessage("");
            void (async () => {
              try {
                const response = await fetch("/api/seramet/public/employee/change-pin", {
                  method: "POST",
                  credentials: "same-origin",
                  headers: { "content-type": "application/json" },
                  signal: AbortSignal.timeout(15000),
                  body: JSON.stringify({
                    currentPin: pin,
                    pin: replacementPin,
                    pinConfirmation: confirmation,
                  }),
                });
                const value = (await response.json().catch(() => ({}))) as { message?: string };
                if (!response.ok)
                  throw new Error(
                    value.message ??
                      "PIN change was not confirmed. Sign in again with your new PIN or ask a manager for a reset.",
                  );
                setMustChangePin(false);
                setPin("");
                setReplacementPin("");
                setConfirmation("");
                setMessage("PIN changed. Sign in with your new PIN.");
              } catch (error) {
                setMessage(
                  error instanceof Error
                    ? error.message
                    : "PIN change was not confirmed. Sign in again or ask a manager.",
                );
              } finally {
                submittingRef.current = false;
                setBusy(false);
              }
            })();
          }}
        >
          <label className="grid gap-1 text-sm font-semibold">
            New PIN
            <input
              type="password"
              inputMode="numeric"
              autoComplete="new-password"
              required
              minLength={replacementLength}
              maxLength={replacementLength}
              className="h-12 rounded-md border border-input bg-background px-3"
              value={replacementPin}
              onChange={(event) => setReplacementPin(event.target.value.replace(/\D/g, ""))}
            />
          </label>
          <label className="grid gap-1 text-sm font-semibold">
            Confirm new PIN
            <input
              type="password"
              inputMode="numeric"
              autoComplete="new-password"
              required
              minLength={replacementLength}
              maxLength={replacementLength}
              className="h-12 rounded-md border border-input bg-background px-3"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value.replace(/\D/g, ""))}
            />
          </label>
          {message && (
            <p role="status" className="text-sm">
              {message}
            </p>
          )}
          <button
            type="submit"
            disabled={
              busy || replacementPin.length !== replacementLength || confirmation !== replacementPin
            }
            className="h-12 rounded-md bg-primary px-4 font-semibold text-primary-foreground disabled:opacity-50"
          >
            {busy ? "Saving…" : "Change PIN"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setMustChangePin(false);
              setPin("");
              setReplacementPin("");
              setConfirmation("");
              setMessage("");
            }}
            className="h-11 text-sm font-semibold text-primary"
          >
            Return to sign in
          </button>
        </form>
      </ScreenMessage>
    );

  return (
    <main className="seramet-auth-mobile seramet-pin-screen min-h-screen bg-background px-4 py-6 text-foreground sm:py-10">
      <div className="mx-auto flex min-h-[calc(100vh-3rem)] w-full max-w-5xl flex-col">
        <header className="seramet-pin-header flex flex-wrap items-center justify-between gap-4">
          <span className="seramet-pin-header-logo">
            <Logo />
          </span>
          <div
            className={`flex items-center gap-2 text-xs font-semibold ${connectionVerified ? "text-success" : "text-muted-foreground"}`}
          >
            {connectionVerified ? <Wifi className="h-4 w-4" /> : <WifiOff className="h-4 w-4" />}
            {startupPending
              ? "Connecting"
              : !online
                ? "Offline"
                : connectionVerified
                  ? "Online"
                  : "Connection unavailable"}
          </div>
        </header>
        <div className="seramet-pin-body grid flex-1 place-items-center py-8">
          <section className="seramet-pin-card grid w-full max-w-3xl overflow-hidden rounded-lg border border-border bg-card shadow-card md:grid-cols-[1fr_1.12fr]">
            <div className="seramet-pin-identity border-b border-border bg-surface p-6 md:border-r md:border-b-0 md:p-8">
              <div className="seramet-pin-hero">
                <div className="seramet-pin-brand flex items-center gap-3" aria-label="Seramet">
                  <span className="seramet-pin-logo">
                    <Logo compact />
                  </span>
                  <span className="text-xl font-bold text-foreground">SERAMET</span>
                </div>
                <h1 className="seramet-pin-title mt-7 text-3xl font-bold">Employee sign in</h1>
                {!deviceReady && (
                  <div
                    role="status"
                    className="mt-4 border-l-2 border-border pl-3 text-sm leading-6 text-muted-foreground"
                  >
                    <p>
                      {startupPending
                        ? "Connecting to Seramet..."
                        : anyDevice
                          ? ANY_DEVICE_NOTE
                          : message ||
                            (startup
                              ? deviceMessage(startup.state)
                              : "Sign in is temporarily unavailable.")}
                    </p>
                    <button
                      type="button"
                      disabled={startupPending || busy}
                      onClick={() => void load()}
                      className="mt-2 inline-flex min-h-9 items-center gap-2 font-semibold text-primary disabled:opacity-50"
                    >
                      <RefreshCcw
                        className={`h-4 w-4 ${startupPending ? "motion-safe:animate-spin" : ""}`}
                        aria-hidden="true"
                      />
                      {startupPending ? "Connecting" : "Try again"}
                    </button>
                  </div>
                )}
                <p className="mt-4 leading-6">
                  <strong className="block text-base text-foreground">{branchName}</strong>
                  {showTenantName ? (
                    <span className="block text-sm text-muted-foreground">{tenantName}</span>
                  ) : null}
                </p>
              </div>
              <div className="seramet-pin-form">
                <label className="mt-7 block text-sm font-semibold">
                  Email or employee code
                  <input
                    ref={identifierRef}
                    value={identifier}
                    disabled={entryDisabled}
                    onChange={(event) => {
                      const nextIdentifier = event.target.value;
                      setPin((current) =>
                        pinAfterIdentityChange(identifier, nextIdentifier, current),
                      );
                      setIdentifier(nextIdentifier);
                    }}
                    autoComplete="username"
                    maxLength={254}
                    className="mt-2 h-11 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                  />
                </label>
                {deviceReady && startup?.employees?.length ? (
                  <div
                    className="seramet-pin-people mt-4 flex flex-wrap gap-2"
                    aria-label="Employees available on this device"
                  >
                    {startup.employees.map((employee) => (
                      <button
                        key={employee.employeeCode}
                        type="button"
                        disabled={entryDisabled}
                        aria-pressed={identifier === employee.employeeCode}
                        className="seramet-pin-person rounded-md border border-border bg-card px-3 py-2 text-left text-xs font-semibold hover:border-primary"
                        onClick={() => {
                          setPin((current) =>
                            pinAfterIdentityChange(identifier, employee.employeeCode, current),
                          );
                          setIdentifier(employee.employeeCode);
                        }}
                      >
                        {employee.displayName}
                      </button>
                    ))}
                  </div>
                ) : null}
                <a
                  ref={administratorLinkRef}
                  href="/login?account=1"
                  className="seramet-pin-admin mt-6 inline-block text-sm font-semibold text-primary"
                >
                  Use administrator account
                </a>
              </div>
            </div>
            <div className="seramet-pin-pad p-6 sm:p-8">
              <div className="seramet-pin-dots flex justify-center gap-3" aria-label="PIN entry">
                {maskedPin.map((filled, index) => (
                  <span
                    key={index}
                    className={`seramet-pin-dot h-3 w-3 rounded-full border border-primary ${filled ? "bg-primary" : "bg-transparent"}`}
                  />
                ))}
              </div>
              <div className="seramet-pin-keys mx-auto mt-7 grid w-full max-w-[286px] grid-cols-3 gap-3">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((digit) => (
                  <Key
                    key={digit}
                    label={digit}
                    disabled={entryDisabled}
                    onClick={() => appendDigit(digit)}
                  />
                ))}
                <Key
                  label="Clear"
                  secondary
                  disabled={entryDisabled || !pin}
                  onClick={() => setPin("")}
                />
                <Key label="0" disabled={entryDisabled} onClick={() => appendDigit("0")} />
                <Key
                  label="Delete"
                  icon={<Delete className="h-5 w-5" />}
                  disabled={entryDisabled || !pin}
                  onClick={() => setPin((current) => current.slice(0, -1))}
                />
              </div>
              {/* On a phone the panel above is off screen, so this reason shows here too. */}
              {message && (deviceReady || anyDevice) ? (
                <p
                  role="alert"
                  className="mt-5 rounded-md bg-danger-soft px-3 py-2 text-center text-sm text-danger"
                >
                  {message}
                </p>
              ) : null}
              <button
                type="button"
                onClick={() => void submit()}
                disabled={entryDisabled || !pinComplete}
                className="seramet-pin-submit mt-5 h-11 w-full rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy ? "Signing in..." : "Sign in"}
              </button>
              <p className="seramet-pin-forgot mt-4 text-center text-xs text-muted-foreground">
                Forgot PIN? Ask your manager.
              </p>
            </div>
          </section>
        </div>
        <InstallSeramet className="mx-auto w-full max-w-md pb-4" />
      </div>
    </main>
  );
}

function Key({
  label,
  icon,
  secondary,
  disabled,
  onClick,
}: {
  label: string;
  icon?: ReactNode;
  secondary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`seramet-pin-key aspect-square min-h-16 rounded-full border text-lg font-bold outline-none transition focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 active:scale-95 motion-reduce:active:scale-100 disabled:opacity-40 ${secondary ? "border-transparent bg-transparent text-xs text-muted-foreground" : "border-border bg-secondary text-foreground hover:border-primary hover:bg-accent"}`}
    >
      <span className="grid place-items-center">
        {icon ?? label}
        {keyLetters[label] ? (
          <span className="seramet-pin-letters" aria-hidden="true">
            {keyLetters[label]}
          </span>
        ) : null}
      </span>
    </button>
  );
}

// Phone keypad letters, shown under the digits as on a phone's own passcode screen.
const keyLetters: Readonly<Record<string, string>> = {
  "2": "ABC",
  "3": "DEF",
  "4": "GHI",
  "5": "JKL",
  "6": "MNO",
  "7": "PQRS",
  "8": "TUV",
  "9": "WXYZ",
};

function ScreenMessage({
  title,
  detail,
  children,
}: {
  title: string;
  detail: string;
  children?: ReactNode;
}) {
  return (
    <main className="grid min-h-screen place-items-center bg-background p-5 text-foreground">
      <section className="w-full max-w-md rounded-lg border border-border bg-card p-6 shadow-card">
        <Logo />
        <h1 className="mt-7 text-xl font-bold">{title}</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">{detail}</p>
        {children}
      </section>
    </main>
  );
}

const ANY_DEVICE_NOTE =
  "This device isn't a till. You can still sign in with your email or employee code and PIN. Taking orders and payments needs the restaurant's till.";

function deviceMessage(state: DeviceStartup["state"]) {
  if (state === "LOCKED") return "Device locked. Contact your administrator.";
  if (state === "REVOKED") return "Device access revoked.";
  if (state === "RETIRED") return "Device retired.";
  if (state === "ACTIVATION_PENDING") return "Waiting for device activation.";
  return ANY_DEVICE_NOTE;
}
