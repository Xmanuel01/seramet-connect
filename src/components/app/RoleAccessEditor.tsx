import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ShieldAlert } from "lucide-react";
import { Btn } from "@/components/app/ui";
import {
  accessLevelLabels,
  accessSections,
  areaLevel,
  areaChoiceKeeping,
  areaLevels,
  permissionChanges,
  riskyToggleKeeping,
  roleAccessSummary,
  simpleEditorPermissions,
  withAreaLevel,
  withRiskyAction,
  type AccessArea,
  type AccessLevel,
} from "@/platform/role-access-catalogue";
import { applyRoleTemplate, roleTemplates } from "@/platform/role-templates";
import type { PermissionCode } from "@/platform/types";

/**
 * One choice per area (No access, View, Use, Manage) and a switch per risky action, saved as one
 * change. It builds the same permission list the server already checks: nobody can grant or
 * remove access they do not hold themselves, except head-office access managers
 * (enterprise.access.manage), whom the server lets change any permission.
 */
export function RoleAccessEditor({
  role,
  editorPermissions,
  editorCanDelegateAll,
  showHeadOffice,
  disabled,
  saving,
  onSave,
  onPendingChange,
  locked,
}: {
  role: { id: string; name: string; permissions: string[] };
  editorPermissions: string[];
  /** Head-office access managers may change any permission. */
  editorCanDelegateAll: boolean;
  showHeadOffice: boolean;
  disabled: boolean;
  saving: boolean;
  /** The role's permissions as loaded go with each save, so someone else's change is not lost. */
  onSave: (permissions: string[], reason: string, basePermissions: string[]) => Promise<boolean>;
  /** Lets the page hold back other edits of this role while changes are unsaved. */
  onPendingChange?: (pending: boolean) => void;
  /** Editing one person: what their role already gives, which can't be taken away here. */
  locked?: readonly PermissionCode[];
}) {
  const saved = role.permissions as PermissionCode[];
  const [draft, setDraft] = useState<PermissionCode[]>(saved);
  const [template, setTemplate] = useState("");
  const [message, setMessage] = useState("");
  const held = useMemo(() => new Set(draft), [draft]);
  const changes = permissionChanges(saved, draft);
  const pending = changes.added.length + changes.removed.length;
  const summary = roleAccessSummary(draft);
  const mine = useMemo(() => new Set(editorPermissions), [editorPermissions]);
  // A change is allowed only when the editor holds every permission it adds or removes.
  const allowed = (next: PermissionCode[]) => {
    const step = permissionChanges(draft, next);
    if (editorCanDelegateAll) return true;
    return [...step.added, ...step.removed].every((code) => mine.has(code));
  };
  const areaChoice = (area: AccessArea, level: AccessLevel) =>
    locked ? areaChoiceKeeping(draft, locked, area, level) : withAreaLevel(draft, area, level);
  const blockedReason = locked
    ? "This comes from their role, or is access you don't have yourself"
    : "You can't give or remove access you don't have yourself";
  const change = (next: PermissionCode[]) => {
    setMessage("");
    setDraft([...new Set(next)]);
  };
  useEffect(() => {
    onPendingChange?.(pending > 0);
  }, [onPendingChange, pending]);
  useEffect(() => () => onPendingChange?.(false), [onPendingChange]);
  // Head office also shows once the draft gives head-office access, e.g. from a template.
  const sections = accessSections.filter(
    (section) =>
      showHeadOffice || !section.headOffice || draft.some((code) => code.startsWith("enterprise.")),
  );

  return (
    // minmax(0,1fr): truncated section summaries must not widen the column past the page.
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      <p className="text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
        {summary.can.length ? `Can: ${summary.can.join(", ")}.` : "No access yet."}
        {summary.risky.length ? ` Also allowed to: ${summary.risky.join(", ")}.` : ""}
      </p>
      <div className="min-w-0 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-card">
        {sections.map((section) => {
          const levels = [...new Set(section.areas.map((area) => areaLevel(area, held)))];
          const only = levels.length === 1 ? levels[0] : undefined;
          const overall =
            levels.length === 0 || only === "NONE"
              ? accessLevelLabels.NONE
              : only && only !== "CUSTOM"
                ? accessLevelLabels[only]
                : "Mixed";
          const riskyOn = (section.risky ?? []).filter((action) =>
            action.permissions.some((code) => held.has(code)),
          );
          return (
            <details key={section.key} className="group min-w-0">
              <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2 px-4 py-3.5">
                <span className="min-w-0 flex-1 text-[14px] font-semibold">{section.label}</span>
                <span
                  className={`shrink-0 rounded-full px-2.5 py-0.5 text-[12px] font-semibold ${
                    overall === "No access" && !riskyOn.length
                      ? "bg-secondary text-muted-foreground"
                      : "bg-accent text-accent-foreground"
                  }`}
                >
                  {overall}
                  {riskyOn.length ? " + risky" : ""}
                </span>
                <ChevronDown
                  size={16}
                  aria-hidden
                  className="shrink-0 transition-transform group-open:rotate-180"
                />
              </summary>
              <div className="grid gap-3 border-t border-border p-3">
                {section.areas.map((area) => (
                  <AreaRow
                    key={area.key}
                    area={area}
                    level={areaLevel(area, held)}
                    disabled={disabled || saving}
                    blockedReason={blockedReason}
                    isAllowed={(level) => {
                      const next = areaChoice(area, level);
                      return next !== null && allowed(next);
                    }}
                    onChoose={(level) => {
                      const next = areaChoice(area, level);
                      if (next) change(next);
                    }}
                  />
                ))}
                {section.risky?.length ? (
                  <div className="grid gap-2 rounded-md bg-warning-soft/60 p-2.5">
                    <div className="flex items-center gap-1.5 text-[12px] font-bold">
                      <ShieldAlert size={14} aria-hidden /> Risky actions
                    </div>
                    {section.risky.map((action) => {
                      // On when any part is held; switching off removes only what is held, so a
                      // partial grant can be cleared by someone holding just those permissions.
                      const some = action.permissions.some((code) => held.has(code));
                      const partial = some && !action.permissions.every((code) => held.has(code));
                      const { on, next } = locked
                        ? riskyToggleKeeping(draft, locked, action)
                        : { on: some, next: withRiskyAction(draft, action, !some) };
                      return (
                        <label key={action.key} className="flex items-center gap-2 text-[12px]">
                          <input
                            type="checkbox"
                            role="switch"
                            checked={on}
                            aria-checked={on}
                            disabled={disabled || saving || !next || !allowed(next)}
                            onChange={() => next && change(next)}
                            className="h-4 w-4 shrink-0 accent-primary"
                          />
                          <span>
                            {action.label}
                            {partial ? " (partly allowed)" : ""}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </details>
          );
        })}
      </div>
      {!locked && (
        <details className="min-w-0 rounded-lg border border-border bg-card">
          <summary className="cursor-pointer px-3 py-3 text-[13px] font-semibold">
            Use a template
          </summary>
          <div className="flex flex-col gap-2 border-t border-border p-3 sm:flex-row sm:items-end">
            <label className="grid min-w-0 flex-1 gap-1 text-[12px] font-semibold">
              Start from a template
              <select
                value={template}
                disabled={disabled || saving}
                onChange={(event) => setTemplate(event.target.value)}
                className="h-9 min-w-0 rounded-md border border-border bg-card px-3 font-normal"
              >
                <option value="">Choose a template…</option>
                {roleTemplates.map((row) => (
                  <option key={row.key} value={row.key}>
                    {row.label}
                  </option>
                ))}
              </select>
            </label>
            <Btn
              disabled={disabled || saving || !template}
              onClick={() => {
                const chosen = roleTemplates.find((row) => row.key === template);
                if (!chosen) return;
                // Advanced-only permissions (ownership transfer, entitlements) are never set here.
                const next = applyRoleTemplate(draft, chosen);
                if (!allowed(next)) {
                  setMessage(
                    `The ${chosen.label} template includes access you don't have yourself, so you can't give it.`,
                  );
                  return;
                }
                change(next);
                setMessage(`${chosen.label} template filled in. Review it, then save.`);
              }}
            >
              Use template
            </Btn>
          </div>
        </details>
      )}

      {message && (
        <p role="status" className="text-[12px] text-muted-foreground">
          {message}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-[12px] text-muted-foreground">
          {pending
            ? `${pending} change${pending === 1 ? "" : "s"} not saved`
            : "No unsaved changes"}
        </span>
        <Btn
          disabled={!pending || saving}
          onClick={() => {
            setDraft(saved);
            setMessage("");
          }}
        >
          Discard
        </Btn>
        <Btn
          variant="primary"
          disabled={!pending || saving || disabled}
          onClick={async () => {
            if (
              await onSave(
                draft,
                `${locked ? "Extra permissions" : "Role access"} updated for ${role.name}`,
                saved,
              )
            )
              setMessage("Saved.");
          }}
        >
          {saving ? "Saving..." : "Save changes"}
        </Btn>
      </div>
    </div>
  );
}

function AreaRow({
  area,
  level,
  disabled,
  blockedReason,
  isAllowed,
  onChoose,
}: {
  area: AccessArea;
  level: AccessLevel | "CUSTOM";
  disabled: boolean;
  blockedReason: string;
  isAllowed: (level: AccessLevel) => boolean;
  onChoose: (level: AccessLevel) => void;
}) {
  return (
    <div className="grid gap-1.5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <div className="min-w-0">
        <div className="flex items-center gap-1 text-[12px] font-semibold">
          {area.label}
          {level === "CUSTOM" && (
            <span className="ml-1 rounded bg-warning-soft px-1.5 py-0.5 text-[10px] font-bold text-warning">
              Custom
            </span>
          )}
        </div>
      </div>
      <div
        role="radiogroup"
        aria-label={area.label}
        className="inline-flex w-fit flex-wrap overflow-hidden rounded-md border border-border"
      >
        {areaLevels(area).map((option) => {
          const blocked = option !== level && !isAllowed(option);
          return (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={option === level}
              disabled={disabled || blocked}
              title={blocked ? blockedReason : undefined}
              onClick={() => onChoose(option)}
              className={`h-8 border-r border-border px-2.5 text-[12px] font-semibold last:border-r-0 disabled:opacity-50 ${
                option === level
                  ? "bg-primary text-primary-foreground"
                  : "bg-card text-foreground hover:bg-secondary"
              }`}
            >
              {accessLevelLabels[option]}
            </button>
          );
        })}
      </div>
    </div>
  );
}
