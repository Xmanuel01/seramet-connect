import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import {
  durationSchema,
  marketplacePolicySchema,
  type AvailabilityDuration,
  type MarketplacePolicy,
} from "@/integrations/marketplace/policies";
import type { StoreState } from "@/integrations/marketplace/operations-view";
import {
  dishWords,
  durationWords,
  orderApi,
  pauseWords,
  policyChanges,
  policyFields,
  unknownDish,
} from "@/integrations/marketplace/policy-words";
import { DurationSelect } from "@/components/app/DurationSelect";
import { filterFieldClass, filterLabelClass } from "@/components/app/page-parts";
import { Btn, Panel } from "@/components/app/ui";

/** One store on a delivery app: open or paused, and how its orders are handled. */
export function StoreSettings({
  connectionId,
  storeName,
  appName,
  headers,
  state,
  when,
  working,
  canSetStatus,
  canManage,
  initialPause,
  onStatus,
  busy,
  onBusy,
  onRecover,
  onSaved,
}: {
  connectionId: string;
  storeName: string;
  appName: string;
  headers: Record<string, string>;
  state: StoreState;
  when: (at: string) => string;
  working: boolean;
  canSetStatus: boolean;
  /** May change the saved settings, not just pause. */
  canManage: boolean;
  initialPause: { duration: AvailabilityDuration; delay: number };
  onStatus: (
    status: "OPEN" | "PAUSED" | "CLOSED_TEMPORARILY",
    duration: AvailabilityDuration,
    delay: string,
  ) => void;
  /** The app is adding cooking time until then; the store stays open. */
  busy: { extraMinutes: number; until: string } | undefined;
  onBusy: (change: { extraMinutes: number; durationMinutes: number } | null) => void;
  onRecover: (() => void) | undefined;
  onSaved: () => Promise<void>;
}) {
  const [saved, setSaved] = useState<MarketplacePolicy>();
  const [policy, setPolicy] = useState<MarketplacePolicy>();
  const [canReject, setCanReject] = useState(false);
  const [revision, setRevision] = useState("");
  const [pause, setPause] = useState<AvailabilityDuration>(initialPause.duration);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [advanced, setAdvanced] = useState(false);

  useEffect(() => {
    if (!canManage) return;
    const abort = new AbortController();
    void fetch(
      `/api/seramet/integrations/marketplace/policy?connectionId=${encodeURIComponent(connectionId)}`,
      { headers, signal: abort.signal },
    )
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok || result.ok !== true)
          throw new Error(result.message ?? "The settings could not be loaded");
        if (abort.signal.aborted) return;
        const loaded = marketplacePolicySchema.parse(result.policy);
        setSaved(loaded);
        setPolicy(loaded);
        setCanReject(result.canReject === true);
        setRevision(result.revision);
        setNotice("");
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted)
          setNotice(error instanceof Error ? error.message : "The settings could not be loaded");
      });
    return () => abort.abort();
  }, [canManage, connectionId, headers, reload]);

  const changes = saved && policy ? policyChanges(saved, policy) : [];
  const save = async () => {
    if (!policy || !changes.length) return;
    setSaving(true);
    setNotice("");
    try {
      const response = await fetch("/api/seramet/integrations/marketplace/policy", {
        method: "POST",
        headers,
        body: JSON.stringify({
          connectionId,
          revision,
          policy,
          reason: changes.join("; ").slice(0, 500),
        }),
      });
      const result = await response.json();
      if (!response.ok || result.ok !== true)
        throw new Error(result.message ?? "The settings were not saved");
      const next = marketplacePolicySchema.parse(result.policy);
      setSaved(next);
      setPolicy(next);
      setRevision(result.revision);
      setNotice("Saved.");
      await onSaved().catch(() => setNotice("Saved. Reload the page to see it everywhere."));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The settings were not saved");
    } finally {
      setSaving(false);
    }
  };

  // Pausing uses what is on the screen, saved or not.
  const pauseFor = policy ? (policy.defaultPauseDuration as AvailabilityDuration) : pause;
  const delay = String(policy ? policy.defaultPauseDelayMinutes : initialPause.delay);
  const validPause = durationSchema.safeParse(pauseFor).success && /^\d+$/.test(delay);
  const closed = ["Paused", "Closed"].includes(state.label);
  const scheduled = state.note?.text === "Pauses";
  const number = (key: NumberField, min: number, max: number) => (
    <label className={filterLabelClass}>
      {policyFields[key][0]}
      <input
        className={filterFieldClass}
        type="number"
        min={min}
        max={max}
        step={1}
        value={Number.isNaN(policy![key]) ? "" : policy![key]}
        onChange={(event) =>
          setPolicy({
            ...policy!,
            [key]: event.target.value === "" ? NaN : Number(event.target.value),
          })
        }
      />
    </label>
  );
  const choice = (
    key: "unmappedItemPolicy" | "uberOrderApi",
    options: Record<string, string>,
    shown: (value: string) => boolean = () => true,
  ): ReactNode => (
    <label className={filterLabelClass}>
      {policyFields[key][0]}
      <select
        className={filterFieldClass}
        value={policy![key] ?? ""}
        onChange={(event) =>
          setPolicy({ ...policy!, [key]: event.target.value } as MarketplacePolicy)
        }
      >
        {Object.entries(options)
          .filter(([value]) => shown(value))
          .map(([value, words]) => (
            <option key={value} value={value}>
              {words}
            </option>
          ))}
      </select>
    </label>
  );

  return (
    <div className="grid max-w-xl gap-4">
      {(state.note || state.error) && (
        <p role="status" className="text-[13px] font-medium">
          {state.note && `${state.note.text} ${when(state.note.at)}. `}
          {state.error && <span className="text-warning">{state.error}</span>}
        </p>
      )}
      {canSetStatus ? (
        <div className="grid grid-cols-2 gap-2">
          {(scheduled || state.label !== "Open") && (
            <Btn
              variant="primary"
              className={closed ? "col-span-2" : undefined}
              disabled={working}
              onClick={() => onStatus("OPEN", "MANUAL", "0")}
            >
              Open
            </Btn>
          )}
          {!closed && (
            <Btn
              disabled={working || !validPause}
              onClick={() => onStatus("PAUSED", pauseFor, delay)}
            >
              Pause
            </Btn>
          )}
          {state.label !== "Closed" && (
            <Btn
              variant="danger"
              className={closed ? "col-span-2" : undefined}
              disabled={working || !validPause}
              onClick={() => {
                const until =
                  pauseFor === "MANUAL"
                    ? "until you open it"
                    : pauseFor === "TODAY"
                      ? "until midnight"
                      : `for ${durationWords(pauseFor, pauseWords)}`;
                if (window.confirm(`Close ${storeName} on ${appName} ${until}?`))
                  onStatus("CLOSED_TEMPORARILY", pauseFor, delay);
              }}
            >
              Close
            </Btn>
          )}
        </div>
      ) : (
        <p className="text-[13px] text-muted-foreground">Open or pause this store in {appName}.</p>
      )}
      {!canManage && canSetStatus && (
        <DurationSelect label="Pause for" value={pause} onChange={setPause} words={pauseWords} />
      )}
      {canSetStatus && <Busy busy={busy} when={when} disabled={working} onChange={onBusy} />}
      {canManage && policy && (
        <Panel className="grid gap-4 p-4">
          {number("defaultPrepMinutes", 1, 240)}
          <DurationSelect
            label="Pause for"
            value={policy.defaultPauseDuration as AvailabilityDuration}
            onChange={(value) => setPolicy({ ...policy, defaultPauseDuration: value })}
            words={pauseWords}
          />
          {choice(
            "unmappedItemPolicy",
            unknownDish,
            (value) =>
              value === "MANAGER_REVIEW" ||
              value === policy.unmappedItemPolicy ||
              (value === "AUTO_REJECT" && canReject),
          )}
          <button
            type="button"
            aria-expanded={advanced}
            onClick={() => setAdvanced((open) => !open)}
            className="flex min-h-11 items-center justify-between text-[14px] font-semibold"
          >
            Advanced
            <ChevronDown className={advanced ? "h-4 w-4 rotate-180" : "h-4 w-4"} aria-hidden />
          </button>
          {advanced && (
            <>
              <DurationSelect
                label="Dish sold out for"
                value={policy.defaultUnavailableDuration as AvailabilityDuration}
                onChange={(value) => setPolicy({ ...policy, defaultUnavailableDuration: value })}
                words={dishWords}
              />
              {number("maximumPrepMinutes", 1, 480)}
              {number("slaWarningMinutes", 1, 240)}
              {number("defaultPauseDelayMinutes", 0, 10080)}
              {policy.uberOrderApi && choice("uberOrderApi", orderApi)}
              <a
                href="/integrations?section=delivery"
                className="text-[13px] font-semibold underline underline-offset-2"
              >
                Connection
              </a>
            </>
          )}
          <Btn
            variant="primary"
            disabled={
              saving || !changes.length || !marketplacePolicySchema.safeParse(policy).success
            }
            onClick={() => void save()}
          >
            {saving ? "Saving" : "Save"}
          </Btn>
        </Panel>
      )}
      {notice && (
        <div role="status" className="flex flex-wrap items-center gap-3 text-[13px] font-medium">
          {notice}
          {canManage && !policy && (
            <Btn onClick={() => setReload((value) => value + 1)}>Try again</Btn>
          )}
        </div>
      )}
      {onRecover && (
        <Btn disabled={working} onClick={onRecover}>
          Check for missing orders
        </Btn>
      )}
    </div>
  );
}

/** More cooking time for a while. The app ends it by itself. */
function Busy({
  busy,
  when,
  disabled,
  onChange,
}: {
  busy: { extraMinutes: number; until: string } | undefined;
  when: (at: string) => string;
  disabled: boolean;
  onChange: (change: { extraMinutes: number; durationMinutes: number } | null) => void;
}) {
  const [extra, setExtra] = useState(15);
  const [length, setLength] = useState(60);
  const pick = (
    label: string,
    value: number,
    onPick: (value: number) => void,
    options: number[],
  ) => (
    <label className={filterLabelClass}>
      {label}
      <select
        className={filterFieldClass}
        disabled={disabled}
        value={value}
        onChange={(event) => onPick(Number(event.target.value))}
      >
        {options.map((minutes) => (
          <option key={minutes} value={minutes}>
            {durationWords(String(minutes), pauseWords)}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <Panel className="grid gap-3 p-4">
      <div className="flex items-center justify-between gap-3 text-[14px]">
        <h2 className="font-semibold">Busy</h2>
        {busy && (
          <span className="text-[12px] font-semibold text-warning">
            +{busy.extraMinutes} min until {when(busy.until)}
          </span>
        )}
      </div>
      <div className="grid grid-cols-2 gap-3">
        {pick("More cooking time", extra, setExtra, [10, 15, 20, 30, 45])}
        {pick("For", length, setLength, [30, 60, 90, 120])}
      </div>
      <div className={busy ? "grid grid-cols-2 gap-2" : "grid gap-2"}>
        <Btn
          disabled={disabled}
          onClick={() => onChange({ extraMinutes: extra, durationMinutes: length })}
        >
          {busy ? "Change" : "Turn on"}
        </Btn>
        {busy && (
          <Btn disabled={disabled} onClick={() => onChange(null)}>
            Turn off
          </Btn>
        )}
      </div>
    </Panel>
  );
}

type NumberField =
  "defaultPrepMinutes" | "maximumPrepMinutes" | "slaWarningMinutes" | "defaultPauseDelayMinutes";
