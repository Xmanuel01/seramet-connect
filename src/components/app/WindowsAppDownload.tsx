import { Download } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { windowsRuntimeDownloadUrl, windowsRuntimeVersion } from "@/lib/windows-runtime-download";

/** The Windows app download at the foot of the navigation, for people who may set up devices. */
export function WindowsAppDownload({ collapsed }: { collapsed: boolean }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label="Download Windows app"
          title={collapsed ? "Download Windows app" : undefined}
          className="flex items-center gap-2 border-t border-border px-4 py-3 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <Download className="h-4 w-4 shrink-0" />
          {!collapsed && <span className="truncate">Download Windows app</span>}
        </button>
      </DialogTrigger>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Seramet for Windows</DialogTitle>
          <DialogDescription>
            Early version {windowsRuntimeVersion}, for one main PC in a branch.
          </DialogDescription>
        </DialogHeader>
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          It can't take sales offline yet. Keep selling in the browser as you do today.
        </p>
        <ul className="ml-5 list-disc space-y-2 text-sm text-muted-foreground">
          <li>Needs 64-bit Windows 10 or 11 and an administrator on that PC.</li>
          <li>
            Windows will warn that it doesn't recognise the app, because it isn't signed yet. Choose
            More info, then Run anyway.
          </li>
          <li>After installing, Seramet support has to connect the PC to your branch.</li>
        </ul>
        <a
          href={windowsRuntimeDownloadUrl}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
        >
          <Download className="h-4 w-4" /> Download for Windows
        </a>
      </DialogContent>
    </Dialog>
  );
}
