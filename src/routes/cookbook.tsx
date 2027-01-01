import { createFileRoute, Link } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AppShell } from "@/components/app/AppShell";
import { ViewChips } from "@/components/app/page-parts";
import { RecordSearch } from "@/components/app/RecordList";
import { Btn, LoadingRecords, Panel, Status } from "@/components/app/ui";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ScaledIngredients } from "@/cookbook/ScaledIngredients";
import { useScaledRecipe } from "@/cookbook/use-scaled-recipe";
import { sourceQuantityLabel } from "@/cookbook/scaling";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { permissions } from "@/platform/permissions";
import { type CookbookRecipe, useCookbook } from "@/cookbook/use-cookbook";

const views = [
  { key: "ALL", label: "All" },
  { key: "MISSING", label: "No method" },
  { key: "DRAFT", label: "Drafts" },
] as const;

export const Route = createFileRoute("/cookbook")({
  // `recipe` opens one recipe, so Recipes and Prep can link to how it is made.
  validateSearch: (search: Record<string, unknown>): { recipe?: string } =>
    typeof search["recipe"] === "string" && search["recipe"] ? { recipe: search["recipe"] } : {},
  head: () => ({
    meta: [
      { title: "Cookbook - Seramet" },
      {
        name: "description",
        content: "Published kitchen methods connected to authoritative recipe versions.",
      },
    ],
  }),
  component: Cookbook,
});

function Cookbook() {
  const { activeTenantId, branchId, currentUser, isAllBranches } = useAppContext();
  return (
    <CookbookWorkspace key={`${activeTenantId}:${branchId}:${currentUser.id}:${isAllBranches}`} />
  );
}

function CookbookWorkspace() {
  const { hasPermission, isAllBranches } = useAppContext();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const cookbook = useCookbook(authoritative && !isAllBranches);
  const canManage =
    cookbook.status === "ready" &&
    authoritative &&
    hasPermission(permissions.cookbookManage) &&
    !isAllBranches;
  const canPublish =
    cookbook.status === "ready" &&
    authoritative &&
    hasPermission(permissions.cookbookPublish) &&
    !isAllBranches;
  const { recipe: openId } = Route.useSearch();
  const [view, setView] = useState<(typeof views)[number]["key"]>("ALL");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<CookbookRecipe | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const actionLock = useRef(false);

  const needle = search.trim().toLowerCase();
  const recipes = cookbook.recipes
    .filter((recipe) => view === "ALL" || methodState(recipe) === view)
    .filter((recipe) =>
      [recipe.name, recipe.menu_item_name, recipe.production_item_name, recipe.menu_item_code].some(
        (value) =>
          String(value ?? "")
            .toLowerCase()
            .includes(needle),
      ),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  const selected = cookbook.recipes.find((recipe) => recipe.id === openId);
  const loaded = cookbook.status === "ready" || cookbook.recipes.length > 0;

  const run = async (task: () => Promise<unknown>, success: string) => {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    setNotice("");
    try {
      await task();
      setNotice(success);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Cookbook operation failed");
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  };

  return (
    <AppShell
      title={selected?.name ?? "Cookbook"}
      actions={selected && methodState(selected) !== "READY" && <MethodStatus recipe={selected} />}
    >
      <div className="grid gap-3">
        {openId && (
          <Link
            to="/cookbook"
            search={{}}
            className="-mt-2 inline-flex min-h-9 items-center gap-1 justify-self-start text-[13px] font-semibold text-primary"
          >
            <ChevronLeft className="h-4 w-4" aria-hidden /> All recipes
          </Link>
        )}
        {(notice || cookbook.error || isAllBranches || !authoritative) && (
          <p role="status" className="text-[13px] font-medium">
            {notice ||
              cookbook.error ||
              (isAllBranches ? "Choose one branch first." : "No connection. Check the internet.")}
          </p>
        )}
        {openId ? (
          selected ? (
            <RecipePage
              key={`${selected.id}:${selected.current_version_id}`}
              recipe={selected}
              canManage={canManage}
              canPublish={canPublish}
              busy={busy}
              onEdit={() => setEditing(selected)}
              onCopy={() =>
                void run(
                  () =>
                    cookbook.command("/api/seramet/cookbook/copy-previous", {
                      recipeId: selected.id,
                      targetRecipeVersionId: selected.current_version_id,
                      changeSummary: "Copied previous published method for review",
                    }),
                  "The last method is here as a draft. Check it, then publish.",
                )
              }
              onPublish={() =>
                void run(
                  () =>
                    cookbook.command("/api/seramet/cookbook/publish", {
                      contentVersionId: selected.latestContent!.id,
                      changeSummary:
                        selected.latestContent!.changeSummary ?? "Approved kitchen method",
                    }),
                  "Published. The kitchen can see it now.",
                )
              }
            />
          ) : loaded ? (
            <p className="text-[13px]">This recipe isn't in this branch's cookbook.</p>
          ) : (
            <Panel>
              <LoadingRecords failed={cookbook.status === "error"} />
            </Panel>
          )
        ) : (
          <>
            <div className="flex">
              <RecordSearch
                label="cookbook"
                placeholder="Search recipe"
                value={search}
                onChange={setSearch}
              />
            </div>
            <ViewChips label="Which recipes" views={views} value={view} onChange={setView} />
            <Panel className="overflow-hidden">
              <ul aria-label="Recipes" className="divide-y divide-border">
                {recipes.map((recipe) => (
                  <li key={recipe.id}>
                    <Link
                      to="/cookbook"
                      search={{ recipe: recipe.id }}
                      className="flex min-h-16 items-center gap-3 px-4 py-2.5 hover:bg-secondary/50"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] font-semibold">
                          {recipe.name}
                        </span>
                        <span className="mt-0.5 block text-[12px] text-muted-foreground">
                          {minutesOf(recipe.latestContent ?? recipe.publishedContent)}
                        </span>
                      </span>
                      <MethodStatus recipe={recipe} />
                      <ChevronRight
                        className="h-4 w-4 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                    </Link>
                  </li>
                ))}
              </ul>
              {!recipes.length &&
                (loaded || isAllBranches ? (
                  <div className="grid justify-items-center gap-2 px-4 py-10 text-[13px] text-muted-foreground">
                    No recipes here.
                    {cookbook.status === "ready" && !cookbook.recipes.length && (
                      <Link to="/recipes" className="text-primary underline">
                        Add recipes
                      </Link>
                    )}
                  </div>
                ) : (
                  <LoadingRecords failed={cookbook.status === "error"} />
                ))}
            </Panel>
          </>
        )}
      </div>

      {editing ? (
        <CookbookEditor
          recipe={editing}
          busy={busy}
          onClose={() => setEditing(null)}
          onSave={(body) =>
            void run(async () => {
              await cookbook.command("/api/seramet/cookbook/drafts", body);
              setEditing(null);
            }, "Saved as a draft. Publish it for the kitchen.")
          }
        />
      ) : null}
    </AppShell>
  );
}

type MethodState = "READY" | "DRAFT" | "MISSING";
const methodState = (recipe: CookbookRecipe): MethodState =>
  recipe.latestContent?.status === "DRAFT"
    ? "DRAFT"
    : recipe.publishedContent
      ? "READY"
      : "MISSING";

function MethodStatus({ recipe }: { recipe: CookbookRecipe }) {
  const state = methodState(recipe);
  return (
    <Status
      className={
        state === "READY"
          ? "bg-success-soft text-success"
          : state === "DRAFT"
            ? "bg-warning-soft text-warning"
            : undefined
      }
    >
      {{ READY: "Ready", DRAFT: "Draft", MISSING: "No method" }[state]}
    </Status>
  );
}

function minutesOf(content: CookbookRecipe["latestContent"]) {
  const minutes = (content?.prepMinutes ?? 0) + (content?.cookMinutes ?? 0);
  return minutes ? `${minutes} min` : "";
}

/** One recipe as a cook reads it: how many, what goes in, what to do. */
function RecipePage({
  recipe,
  canManage,
  canPublish,
  busy,
  onEdit,
  onCopy,
  onPublish,
}: {
  recipe: CookbookRecipe;
  canManage: boolean;
  canPublish: boolean;
  busy: boolean;
  onEdit: () => void;
  onCopy: () => void;
  onPublish: () => void;
}) {
  const scale = useScaledRecipe(recipe);
  // People who write methods see their draft; the kitchen sees what was published.
  const content = canManage
    ? (recipe.latestContent ?? recipe.publishedContent)
    : recipe.publishedContent;
  const facts = [
    content?.prepMinutes && `Prepare ${content.prepMinutes} min`,
    content?.cookMinutes && `Cook ${content.cookMinutes} min`,
    content?.portionLabel,
  ].filter(Boolean);
  return (
    <div className="grid max-w-3xl gap-3">
      {content?.imageUrl && (
        <img
          src={content.imageUrl}
          alt={recipe.name}
          className="max-h-64 w-full rounded-xl border border-border object-cover"
        />
      )}
      {facts.length > 0 && <p className="text-[13px] text-muted-foreground">{facts.join(" · ")}</p>}
      <Panel className="p-4">
        <ScaledIngredients scale={scale} />
      </Panel>
      <Panel className="p-4">
        {content?.method.length ? (
          <ol aria-label="Method" className="grid gap-4">
            {content.method.map((step) => (
              <li key={step.step} className="flex gap-3 text-[14px] leading-6">
                <span className="num w-5 shrink-0 font-bold text-primary">{step.step}</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {step.title && <span className="block font-semibold">{step.title}</span>}
                  {step.instruction}
                  {(step.durationMinutes || step.temperature || step.checkpoint) && (
                    <span className="block text-[12px] text-muted-foreground">
                      {[
                        step.durationMinutes && `${step.durationMinutes} min`,
                        step.temperature,
                        step.checkpoint,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="py-4 text-center text-[13px] text-muted-foreground">
            Nobody has written how to make this yet.
          </p>
        )}
        {content?.chefNotes && (
          <p className="mt-4 whitespace-pre-wrap border-t border-border pt-3 text-[13px]">
            {content.chefNotes}
          </p>
        )}
        {content?.sourceDocument && canManage && (
          <p className="mt-3 text-[12px] text-muted-foreground">From {content.sourceDocument}</p>
        )}
      </Panel>
      <div className="grid grid-cols-2 gap-2 sm:flex">
        {canPublish && recipe.latestContent?.status === "DRAFT" && (
          <Btn variant="primary" className="max-sm:col-span-2" disabled={busy} onClick={onPublish}>
            Publish
          </Btn>
        )}
        {canManage && (
          <Btn disabled={busy} onClick={onEdit}>
            {content ? "Edit" : "Write the method"}
          </Btn>
        )}
        {canManage && !recipe.latestContent && recipe.previousPublishedContent && (
          <Btn disabled={busy} onClick={onCopy}>
            Use the last method
          </Btn>
        )}
        <Btn disabled={Boolean(scale.error)} onClick={() => window.print()}>
          Print
        </Btn>
      </div>
      {createPortal(
        <div data-print-card="page" className="hidden">
          <h1 className="text-2xl font-bold">{recipe.name}</h1>
          <p>
            {[scale.makes, ...facts, content?.status === "DRAFT" && "Draft"]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <ul>
            {scale.lines.map((line) => (
              <li key={line.id}>
                <strong>{line.amount}</strong> {line.name}
                {line.note && ` (${line.note})`}
              </li>
            ))}
          </ul>
          <ol>
            {(content?.method ?? []).map((step) => (
              <li key={step.step}>
                {[step.title, step.instruction].filter(Boolean).join(": ")}
                {step.temperature && ` (${step.temperature})`}
              </li>
            ))}
          </ol>
          {content?.chefNotes && <p className="whitespace-pre-wrap">{content.chefNotes}</p>}
        </div>,
        document.body,
      )}
    </div>
  );
}

function CookbookEditor({
  recipe,
  busy,
  onClose,
  onSave,
}: {
  recipe: CookbookRecipe;
  busy: boolean;
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => void;
}) {
  const seed = recipe.latestContent ?? recipe.publishedContent;
  const [prepMinutes, setPrepMinutes] = useState(String(seed?.prepMinutes ?? 0));
  const [cookMinutes, setCookMinutes] = useState(String(seed?.cookMinutes ?? 0));
  const [portionLabel, setPortionLabel] = useState(seed?.portionLabel ?? formatYield(recipe));
  const [imageUrl, setImageUrl] = useState(seed?.imageUrl ?? "");
  const [chefNotes, setChefNotes] = useState(seed?.chefNotes ?? "");
  const [sourceDocument, setSourceDocument] = useState(seed?.sourceDocument ?? "");
  const [sourceReference, setSourceReference] = useState(seed?.sourceReference ?? "");
  const [changeSummary, setChangeSummary] = useState("");
  const [methodText, setMethodText] = useState(
    seed?.method.map((step) => step.instruction).join("\n") ?? "",
  );
  const [error, setError] = useState("");

  const importMethod = async (file: File) => {
    setError("");
    try {
      if (file.size > 800_000 || !file.name.toLowerCase().endsWith(".txt"))
        throw new Error("Choose a UTF-8 text file under 800 KB.");
      const content = await file.text();
      const steps = content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (!steps.length || steps.length > 200 || steps.some((step) => step.length > 4000))
        throw new Error("Import must contain 1–200 steps, each no more than 4,000 characters.");
      setMethodText(steps.join("\n"));
      setSourceDocument(file.name.slice(0, 500));
      setChangeSummary("Imported method for review");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not import method");
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError("");
    const method = methodText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((instruction, index) => ({ step: index + 1, instruction }));
    if (!method.length) {
      setError("Add at least one cooking step.");
      return;
    }
    if (changeSummary.trim().length < 3) {
      setError("Add a short change summary for the revision history.");
      return;
    }
    onSave({
      recipeId: recipe.id,
      recipeVersionId: recipe.current_version_id,
      prepMinutes: Number(prepMinutes || 0),
      cookMinutes: Number(cookMinutes || 0),
      portionLabel: portionLabel.trim() || undefined,
      imageUrl: imageUrl.trim() || undefined,
      chefNotes: chefNotes.trim() || undefined,
      method,
      media: seed?.media ?? [],
      sourceDocument: sourceDocument.trim() || undefined,
      sourceReference: sourceReference.trim() || undefined,
      changeSummary: changeSummary.trim(),
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>How to make {recipe.name}</DialogTitle>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Minutes to prepare">
              <input
                className={inputClass}
                type="number"
                min="0"
                value={prepMinutes}
                onChange={(event) => setPrepMinutes(event.target.value)}
              />
            </Field>
            <Field label="Minutes to cook">
              <input
                className={inputClass}
                type="number"
                min="0"
                value={cookMinutes}
                onChange={(event) => setCookMinutes(event.target.value)}
              />
            </Field>
            <Field label="Makes">
              <input
                className={inputClass}
                value={portionLabel}
                onChange={(event) => setPortionLabel(event.target.value)}
              />
            </Field>
          </div>
          <Field label="Bring in from a text file">
            <input
              className={inputClass}
              type="file"
              accept=".txt,text/plain"
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void importMethod(file);
                event.target.value = "";
              }}
            />
          </Field>
          <Field label="Steps, one on each line">
            <textarea
              className={textareaClass}
              rows={10}
              value={methodText}
              onChange={(event) => setMethodText(event.target.value)}
              placeholder={"Prepare ingredients\nHeat the pan\nCook until ready"}
            />
          </Field>
          <Field label="Notes">
            <textarea
              className={textareaClass}
              rows={4}
              value={chefNotes}
              onChange={(event) => setChefNotes(event.target.value)}
            />
          </Field>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Photo link">
              <input
                className={inputClass}
                value={imageUrl}
                onChange={(event) => setImageUrl(event.target.value)}
                placeholder="https://..."
              />
            </Field>
            <Field label="Where it came from">
              <input
                className={inputClass}
                value={sourceDocument}
                onChange={(event) => setSourceDocument(event.target.value)}
                placeholder="Kitchen cookbook v1"
              />
            </Field>
          </div>
          <Field label="Page or link">
            <input
              className={inputClass}
              value={sourceReference}
              onChange={(event) => setSourceReference(event.target.value)}
              placeholder="Page, section, document URL or reference"
            />
          </Field>
          <Field label="What changed">
            <input
              className={inputClass}
              value={changeSummary}
              onChange={(event) => setChangeSummary(event.target.value)}
              placeholder="Standardized cooking steps and timing"
            />
          </Field>
          {error ? (
            <div className="rounded-md bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</div>
          ) : null}
          <div className="flex justify-end gap-2">
            <Btn type="button" disabled={busy} onClick={onClose}>
              Cancel
            </Btn>
            <Btn type="submit" variant="primary" disabled={busy}>
              Save draft
            </Btn>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1.5 text-[12px] font-semibold text-muted-foreground">
      {label}
      {children}
    </label>
  );
}

function formatYield(recipe: CookbookRecipe) {
  return `${sourceQuantityLabel(recipe.yield_quantity_minor)} ${recipe.yield_unit_symbol ?? ""}`.trim();
}

const inputClass =
  "h-10 w-full rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none focus:border-primary";
const textareaClass =
  "w-full rounded-md border border-border bg-card px-3 py-2 text-[13px] text-foreground outline-none focus:border-primary";
