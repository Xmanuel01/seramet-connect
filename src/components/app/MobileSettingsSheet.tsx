import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import {
  ChevronRight,
  KeyRound,
  LogOut,
  Moon,
  RefreshCw,
  Settings,
  Store,
  Sun,
  X,
} from "lucide-react";
import { InstallSeramet } from "@/components/app/InstallSeramet";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { SheetDragArea } from "./SheetDragArea";

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userName: string;
  role: string;
  companyName: string;
  branch: string;
  theme: string;
  onToggleTheme: () => void;
  /** Restaurant setup page, when the signed-in person may open it. */
  setupTo?: string;
  onChangePassword: () => void;
  onSignOut: () => void;
};

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (
    (parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "")
  ).toUpperCase();
}

function Group({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      {label ? <h3 className="seramet-settings-heading">{label}</h3> : null}
      <div className="seramet-settings-group">{children}</div>
    </section>
  );
}

/** Phone settings: slides up from the bottom; only settings that work today are listed. */
export function MobileSettingsSheet({
  open,
  onOpenChange,
  userName,
  role,
  companyName,
  branch,
  theme,
  onToggleTheme,
  setupTo,
  onChangePassword,
  onSignOut,
}: Props) {
  const close = () => onOpenChange(false);
  const dark = theme === "dark";
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        className="seramet-mobile-drawer seramet-more-sheet seramet-settings-sheet flex h-[94dvh] flex-col gap-0 rounded-t-[28px] border-0 bg-background p-0"
      >
        <SheetDragArea onClose={close}>
          <div className="grid grid-cols-[44px_1fr_44px] items-center px-4 pb-2">
            <button
              type="button"
              onClick={close}
              className="seramet-round-button seramet-round-button-muted"
              aria-label="Close settings"
            >
              <X className="h-[18px] w-[18px]" />
            </button>
            <SheetTitle className="text-center text-[17px] font-bold">Settings</SheetTitle>
            <span />
          </div>
          <SheetDescription className="sr-only">
            Account, appearance and this device
          </SheetDescription>
        </SheetDragArea>
        <div className="flex-1 overflow-y-auto px-4 pb-[calc(2rem+env(safe-area-inset-bottom))]">
          <div className="flex flex-col gap-4 pt-2">
            <div className="seramet-settings-group flex items-center gap-3 p-3.5">
              <span className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-primary text-[15px] font-extrabold text-primary-foreground">
                {initials(userName) || "S"}
              </span>
              <div className="min-w-0">
                <div className="truncate text-[16px] font-bold">{userName}</div>
                <div className="truncate text-[13px] text-muted-foreground">{role}</div>
              </div>
            </div>
            <Group>
              <div className="seramet-settings-row">
                <Store className="h-5 w-5" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">Restaurant</span>
                <span className="seramet-settings-value truncate">
                  {companyName ? `${companyName} · ${branch}` : branch}
                </span>
              </div>
              {setupTo ? (
                <Link to={setupTo as never} onClick={close} className="seramet-settings-row">
                  <Settings className="h-5 w-5" aria-hidden="true" />
                  <span className="flex-1">Restaurant settings</span>
                  <ChevronRight className="h-[17px] w-[17px] text-muted-foreground" />
                </Link>
              ) : null}
            </Group>
            <Group label="Appearance">
              <div className="seramet-settings-row" role="radiogroup" aria-label="Appearance">
                {dark ? <Moon className="h-5 w-5" /> : <Sun className="h-5 w-5" />}
                <span className="flex-1">Theme</span>
                <span className="seramet-segmented">
                  {(["light", "dark"] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={(option === "dark") === dark}
                      className={cn((option === "dark") === dark && "seramet-segmented-on")}
                      onClick={() => {
                        if ((option === "dark") !== dark) onToggleTheme();
                      }}
                    >
                      {option === "dark" ? "Dark" : "Light"}
                    </button>
                  ))}
                </span>
              </div>
            </Group>
            <Group label="This device">
              <button
                type="button"
                className="seramet-settings-row"
                onClick={() => window.location.reload()}
              >
                <RefreshCw className="h-5 w-5" aria-hidden="true" />
                <span className="flex-1 text-left">Reload Seramet</span>
              </button>
              <InstallSeramet className="seramet-settings-install px-3.5 py-3" />
            </Group>
            <Group label="Account">
              <button type="button" className="seramet-settings-row" onClick={onChangePassword}>
                <KeyRound className="h-5 w-5" aria-hidden="true" />
                <span className="flex-1 text-left">Change password or PIN</span>
              </button>
            </Group>
            <Group>
              <button
                type="button"
                className="seramet-settings-row justify-center font-semibold text-danger"
                onClick={onSignOut}
              >
                <LogOut className="h-5 w-5" aria-hidden="true" />
                Sign out of this device
              </button>
            </Group>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
