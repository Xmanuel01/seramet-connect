import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Contrast, ImageIcon, Save, Trash2, Upload } from "lucide-react";
import { useAppContext } from "@/lib/app-context";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getSerametAccessToken } from "@/lib/access-token";
import { permissions } from "@/platform/permissions";
import { latestPrintBridgeVersion } from "@/lib/print-bridge-client-config";
import {
  printableLogoToDataUrl,
  invertPrintableLogo,
  processReceiptLogoFile,
  toPrintableLogo,
  type PrintableReceiptLogo,
} from "@/lib/receipt-logo";
import {
  normalizeReceiptLogoOptions,
  prepareReceiptLogo,
  type ReceiptLogoOptions,
  type ReceiptLogoPreview,
} from "../../../printing-core/receipt-logo.mjs";
import type { RichPaper } from "../../../printing-core/rich-render.mjs";
import { Btn, InfoTip, Panel, PanelHead, Status } from "@/components/app/ui";

type Scope = "COMPANY" | "BRANCH";
type SavedLogo = ReceiptLogoPreview & { updatedAt: string };
type LogoDraft = { scope: Scope; logo: PrintableReceiptLogo; printOptions: ReceiptLogoOptions };
type SavedLogos = { company?: SavedLogo; branch?: SavedLogo };
const PAPER_DOTS = { "80mm": 576, "58mm": 384 } as const;

function logoPreview(logo: ReceiptLogoPreview, paper: RichPaper) {
  const printed = prepareReceiptLogo(logo, paper, logo.printOptions);
  return printed ? { src: printableLogoToDataUrl(printed), width: printed.width } : undefined;
}

function LogoPreview({
  image,
  paper,
  alt,
}: {
  image: ReturnType<typeof logoPreview>;
  paper: RichPaper;
  alt: string;
}) {
  return (
    <div className="mx-auto flex min-h-28 w-full max-w-[400px] items-center justify-center rounded-md border border-border bg-white py-3">
      {image ? (
        <img
          src={image.src}
          alt={alt}
          className="h-auto [image-rendering:pixelated]"
          style={{ width: `${(image.width / PAPER_DOTS[paper]) * 100}%` }}
        />
      ) : (
        <span className="text-xs text-neutral-600">No printable ink</span>
      )}
    </div>
  );
}

/**
 * The logo printed at the top of bills, receipts and invoices. A branch logo,
 * when set, replaces the company logo for that branch.
 */
export function ReceiptLogoPanel({
  businessName,
  onInUseChange,
}: {
  businessName: string;
  /** The logo this branch prints now, for receipt previews elsewhere on the page. */
  onInUseChange?: (logo: ReceiptLogoPreview | undefined) => void;
}) {
  const { activeTenantId, branch, branchId, hasPermission } = useAppContext();
  const mayManage = hasPermission(permissions.settingsHardwareManage);
  const mayManageCompany = mayManage && hasPermission(permissions.settingsOrganisationManage);
  const [saved, setSaved] = useState<SavedLogos>({});
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState<LogoDraft | null>(null);
  const [paper, setPaper] = useState<RichPaper>("80mm");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const scopeKey = `${activeTenantId}:${branchId}`;
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;

  const headers = useCallback(
    () => ({
      "Content-Type": "application/json",
      "x-seramet-branch-id": branchId,
      "x-seramet-tenant-id": activeTenantId,
      ...(getSerametAccessToken() ? { Authorization: `Bearer ${getSerametAccessToken()}` } : {}),
    }),
    [activeTenantId, branchId],
  );
  const call = useCallback(
    async (method: "GET" | "PUT" | "DELETE", body?: unknown, query = "") => {
      const response = await authenticatedFetch(`/api/seramet/printing/receipt-logo${query}`, {
        method,
        headers: headers(),
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15000),
      });
      const result = (await response.json().catch(() => ({}))) as SavedLogos & {
        message?: string;
      };
      if (!response.ok) throw new Error(result.message || "Couldn't update the logo. Try again.");
      return { company: result.company, branch: result.branch } as SavedLogos;
    },
    [headers],
  );
  useEffect(() => {
    let current = true;
    setLoaded(false);
    setSaved({});
    setDraft(null);
    setBusy(false);
    setNotice("");
    void call("GET")
      .then((logos) => current && setSaved(logos))
      .catch(() => current && setNotice("Couldn't load the saved logo."))
      .finally(() => current && setLoaded(true));
    return () => {
      current = false;
    };
  }, [call]);

  const inUse = saved.branch ?? saved.company;
  useEffect(() => {
    onInUseChange?.(
      inUse
        ? {
            width: inUse.width,
            height: inUse.height,
            data: inUse.data,
            printOptions: normalizeReceiptLogoOptions(inUse.printOptions),
          }
        : undefined,
    );
  }, [inUse, onInUseChange]);
  const inUseLabel = saved.branch ? `${branch} logo` : saved.company ? "Company logo" : "No logo";
  // Show the logo in proportion to the selected paper, not stretched to fill a fixed box.
  const inUseImage = useMemo(() => (inUse ? logoPreview(inUse, paper) : undefined), [inUse, paper]);
  const draftImage = useMemo(
    () =>
      draft ? logoPreview({ ...draft.logo, printOptions: draft.printOptions }, paper) : undefined,
    [draft, paper],
  );
  const edit = (scope: Scope, savedLogo: SavedLogo, invert = false) => {
    const logo = { width: savedLogo.width, height: savedLogo.height, data: savedLogo.data };
    setDraft({
      scope,
      logo: invert ? invertPrintableLogo(logo) : logo,
      printOptions: normalizeReceiptLogoOptions(savedLogo.printOptions),
    });
    setNotice("");
  };

  const choose = async (event: ChangeEvent<HTMLInputElement>, scope: Scope) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const asset = await processReceiptLogoFile(
        file,
        scope === "BRANCH" ? "Branch" : "Company",
        scope === "BRANCH" ? branch : undefined,
        150,
        businessName,
      );
      if (scopeRef.current !== scopeKey) return;
      setDraft({
        scope,
        logo: toPrintableLogo(asset),
        printOptions: normalizeReceiptLogoOptions(
          (scope === "BRANCH" ? saved.branch : saved.company)?.printOptions,
        ),
      });
      setNotice("");
    } catch {
      if (scopeRef.current === scopeKey) setNotice("Couldn't read this image. Try a PNG or JPG.");
    }
  };
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const result = await call("PUT", {
        scope: draft.scope,
        logo: draft.logo,
        printOptions: draft.printOptions,
      });
      if (scopeRef.current !== scopeKey) return;
      setSaved(result);
      setNotice(
        draft.scope === "BRANCH"
          ? `Saved. ${branch} now prints this logo. Print a test receipt to check it.`
          : "Saved. Branches without their own logo now print this one. Print a test receipt to check it.",
      );
      setDraft(null);
    } catch (error) {
      if (scopeRef.current === scopeKey)
        setNotice(error instanceof Error ? error.message : "Couldn't save the logo.");
    } finally {
      if (scopeRef.current === scopeKey) setBusy(false);
    }
  };
  const remove = async (scope: Scope) => {
    setBusy(true);
    try {
      const result = await call("DELETE", undefined, `?scope=${scope}`);
      if (scopeRef.current !== scopeKey) return;
      setSaved(result);
      setDraft(null);
      setNotice(scope === "BRANCH" ? `${branch} logo removed.` : "Company logo removed.");
    } catch (error) {
      if (scopeRef.current === scopeKey)
        setNotice(error instanceof Error ? error.message : "Couldn't remove the logo.");
    } finally {
      if (scopeRef.current === scopeKey) setBusy(false);
    }
  };

  const picker = (scope: Scope, label: string) => (
    <label className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-secondary/30 px-4 py-4 text-[13px] font-semibold hover:bg-secondary">
      <Upload className="h-4 w-4 text-primary" />
      {label}
      <input
        type="file"
        accept="image/*"
        onChange={(event) => void choose(event, scope)}
        className="hidden"
        disabled={busy || !loaded}
      />
    </label>
  );

  return (
    <Panel className="mb-4">
      <PanelHead
        title="Receipt logo"
        sub="Prints on bills, receipts and invoices"
        right={<ImageIcon className="h-4 w-4 text-primary" />}
      />
      <div className="grid gap-4 p-4 text-[13px] lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">Printing now in {branch}</span>
            <Status>{loaded ? inUseLabel : "Loading"}</Status>
          </div>
          <label className="flex items-center justify-between gap-2 text-xs">
            Preview paper
            <select
              className="rounded-md border border-border bg-card px-2 py-1"
              value={paper}
              onChange={(event) => setPaper(event.target.value as RichPaper)}
            >
              <option value="80mm">80mm</option>
              <option value="58mm">58mm</option>
            </select>
          </label>
          {inUse ? (
            <LogoPreview image={inUseImage} paper={paper} alt={`${inUseLabel} as it prints`} />
          ) : (
            <p className="rounded-md border border-dashed border-border p-4 text-muted-foreground">
              No logo yet. Receipts print your business name, {businessName}, at the top.
            </p>
          )}
          {mayManage && (
            <div className="flex flex-wrap gap-2">
              {inUse && (saved.branch || mayManageCompany) && (
                <>
                  <Btn
                    disabled={busy || !loaded}
                    onClick={() => edit(saved.branch ? "BRANCH" : "COMPANY", inUse)}
                  >
                    Edit logo size &amp; ink
                  </Btn>
                  <Btn
                    disabled={busy || !loaded}
                    onClick={() => edit(saved.branch ? "BRANCH" : "COMPANY", inUse, true)}
                  >
                    <Contrast className="h-4 w-4" />
                    Invert colours
                  </Btn>
                </>
              )}
              {saved.branch && saved.company && mayManageCompany && (
                <Btn disabled={busy || !loaded} onClick={() => edit("COMPANY", saved.company!)}>
                  Edit company logo
                </Btn>
              )}
              {saved.branch && (
                <Btn disabled={busy || !loaded} onClick={() => void remove("BRANCH")}>
                  <Trash2 className="h-4 w-4" />
                  Remove {branch} logo
                </Btn>
              )}
              {saved.company && mayManageCompany && (
                <Btn disabled={busy || !loaded} onClick={() => void remove("COMPANY")}>
                  <Trash2 className="h-4 w-4" />
                  Remove company logo
                </Btn>
              )}
            </div>
          )}
          <p className="text-[12px] text-muted-foreground">
            Logo size and ink are prepared by Seramet. For larger text-mode headings, update each
            till to Print Bridge {latestPrintBridgeVersion} or newer.
          </p>
        </div>
        {mayManage ? (
          <div className="space-y-3">
            <div className="grid gap-2 sm:grid-cols-2">
              {mayManageCompany && picker("COMPANY", "Choose company logo")}
              {picker("BRANCH", `Choose ${branch} logo`)}
            </div>
            {draft && (
              <div className="space-y-3 rounded-lg border border-border bg-secondary/30 p-3">
                <div className="flex items-center gap-1 font-semibold">
                  {draft.scope === "BRANCH" ? `New ${branch} logo` : "New company logo"}: how it
                  will print
                  <InfoTip label="About logo printing">
                    Thermal printers print black only. Simple, high-contrast logos print best.
                  </InfoTip>
                </div>
                <LogoPreview image={draftImage} paper={paper} alt="New logo in black and white" />
                <div className="grid gap-2 sm:grid-cols-2">
                  <label className="grid gap-1 text-xs font-medium">
                    Logo print size
                    <select
                      className="rounded-md border border-border bg-card px-2 py-2"
                      value={draft.printOptions.size}
                      disabled={busy}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          printOptions: {
                            ...draft.printOptions,
                            size: event.target.value as ReceiptLogoOptions["size"],
                          },
                        })
                      }
                    >
                      <option value="compact">Compact</option>
                      <option value="standard">Standard</option>
                      <option value="large">Large (paper limits apply)</option>
                    </select>
                  </label>
                  <label className="grid gap-1 text-xs font-medium">
                    Logo ink strength
                    <select
                      className="rounded-md border border-border bg-card px-2 py-2"
                      value={draft.printOptions.ink}
                      disabled={busy}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          printOptions: {
                            ...draft.printOptions,
                            ink: event.target.value as ReceiptLogoOptions["ink"],
                          },
                        })
                      }
                    >
                      <option value="balanced">Balanced</option>
                      <option value="enhanced">Enhanced thin strokes</option>
                    </select>
                  </label>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Btn
                    disabled={busy}
                    onClick={() => setDraft({ ...draft, logo: invertPrintableLogo(draft.logo) })}
                  >
                    <Contrast className="h-4 w-4" />
                    Invert colours
                  </Btn>
                  <Btn variant="primary" disabled={busy} onClick={() => void save()}>
                    <Save className="h-4 w-4" />
                    {busy ? "Saving..." : "Save logo"}
                  </Btn>
                  <Btn disabled={busy} onClick={() => setDraft(null)}>
                    Cancel
                  </Btn>
                </div>
              </div>
            )}
            {notice && <p className="text-[12px]">{notice}</p>}
          </div>
        ) : (
          <p className="text-muted-foreground">Ask a manager to change the receipt logo.</p>
        )}
      </div>
    </Panel>
  );
}
