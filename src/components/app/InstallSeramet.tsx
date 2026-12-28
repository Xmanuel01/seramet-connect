import { useEffect, useState } from "react";
import { Download, Share, Smartphone, X } from "lucide-react";

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

type InstallPlatform = "ios" | "android" | "other";

export function InstallSeramet({ className = "" }: { className?: string }) {
  const [platform, setPlatform] = useState<InstallPlatform>("other");
  const [standalone, setStandalone] = useState(false);
  const [prompt, setPrompt] = useState<InstallPromptEvent | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const navigatorWithStandalone = navigator as Navigator & { standalone?: boolean };
    const media = window.matchMedia("(display-mode: standalone)");
    // The Windows app (installer/windows/app) is already installed; its window has this object.
    const windowsApp = Boolean(
      (window as Window & { chrome?: { webview?: unknown } }).chrome?.webview,
    );
    const updateMode = () =>
      setStandalone(windowsApp || media.matches || navigatorWithStandalone.standalone === true);
    const ua = navigator.userAgent;
    setPlatform(
      /iPhone|iPad|iPod/i.test(ua) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
        ? "ios"
        : /Android/i.test(ua)
          ? "android"
          : "other",
    );
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setPrompt(event as InstallPromptEvent);
    };
    const onInstalled = () => {
      setStandalone(true);
      setPrompt(null);
      setShowHelp(false);
    };
    updateMode();
    media.addEventListener("change", updateMode);
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      media.removeEventListener("change", updateMode);
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  async function install() {
    if (!prompt) {
      setShowHelp(true);
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice.outcome === "accepted") setShowHelp(false);
    } catch {
      setShowHelp(true);
    } finally {
      setPrompt(null);
      setBusy(false);
    }
  }

  if (standalone) return null;
  return (
    <div className={className}>
      <button
        type="button"
        onClick={() => void install()}
        disabled={busy}
        className="flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border border-border bg-card px-3 text-sm font-semibold text-primary hover:bg-accent disabled:opacity-50"
      >
        <Download className="h-4 w-4" aria-hidden="true" />{" "}
        {busy ? "Opening install…" : "Install Seramet"}
      </button>
      {showHelp && (
        <section
          className="mt-2 rounded-lg border border-border bg-card p-3 text-left text-sm text-foreground"
          aria-label="Installation instructions"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 font-semibold">
              <Smartphone className="h-4 w-4 text-primary" aria-hidden="true" /> Add to your home
              screen
            </span>
            <button
              type="button"
              className="grid min-h-11 min-w-11 place-items-center rounded-lg hover:bg-secondary"
              aria-label="Close installation instructions"
              onClick={() => setShowHelp(false)}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          {platform === "ios" ? (
            <ol className="ml-5 list-decimal space-y-2 text-muted-foreground">
              <li>Open Seramet in Safari.</li>
              <li>
                Tap Share <Share className="inline h-4 w-4" aria-hidden="true" />, then Add to Home
                Screen.
              </li>
              <li>Enable Open as Web App if offered, then tap Add.</li>
            </ol>
          ) : (
            <ol className="ml-5 list-decimal space-y-2 text-muted-foreground">
              <li>Open Seramet in your device's browser.</li>
              <li>
                Open the browser menu and choose Install app or Add to Home screen, if available.
              </li>
              <li>Launch Seramet from its icon.</li>
            </ol>
          )}
          <p className="mt-3 text-xs text-muted-foreground">
            This installs the Seramet web app, not a browser extension. Sign in with your existing
            account. Offline transaction support depends on your branch configuration.
          </p>
        </section>
      )}
    </div>
  );
}
