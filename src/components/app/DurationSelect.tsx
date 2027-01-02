import {
  MAX_MARKETPLACE_DURATION_MINUTES,
  type AvailabilityDuration,
} from "@/integrations/marketplace/policies";
import { durationWords } from "@/integrations/marketplace/policy-words";
import { filterFieldClass, filterLabelClass } from "@/components/app/page-parts";

const quick = [15, 30, 60, 120, 240];

export function DurationSelect({
  label,
  value,
  onChange,
  words,
  disabled = false,
}: {
  label: string;
  value: AvailabilityDuration;
  onChange: (value: AvailabilityDuration) => void;
  /** What midnight and "no end" are called here. */
  words: { today: string; manual: string };
  disabled?: boolean;
}) {
  const typed = value !== "MANUAL" && value !== "TODAY" && !quick.includes(Number(value));
  return (
    <div className="grid gap-2">
      <label className={filterLabelClass}>
        {label}
        <select
          className={filterFieldClass}
          disabled={disabled}
          value={typed ? "OTHER" : value}
          onChange={(event) =>
            onChange(
              event.target.value === "OTHER" ? "45" : (event.target.value as AvailabilityDuration),
            )
          }
        >
          {quick.map((minutes) => (
            <option key={minutes} value={String(minutes)}>
              {durationWords(String(minutes), words)}
            </option>
          ))}
          <option value="TODAY">{words.today}</option>
          <option value="MANUAL">{words.manual}</option>
          <option value="OTHER">Other</option>
        </select>
      </label>
      {typed && (
        <label className={filterLabelClass}>
          Minutes
          <input
            aria-label={`${label}, minutes`}
            type="number"
            min={1}
            max={MAX_MARKETPLACE_DURATION_MINUTES}
            step={1}
            disabled={disabled}
            className={filterFieldClass}
            value={value}
            onChange={(event) => onChange(event.target.value as AvailabilityDuration)}
          />
        </label>
      )}
    </div>
  );
}
