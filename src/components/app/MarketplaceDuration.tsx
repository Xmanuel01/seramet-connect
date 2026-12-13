import {
  MAX_MARKETPLACE_DURATION_MINUTES,
  type AvailabilityDuration,
} from "@/integrations/marketplace/policies";

export function MarketplaceDuration({
  label,
  value,
  onChange,
  timeZone,
}: {
  label: string;
  value: AvailabilityDuration;
  onChange: (value: AvailabilityDuration) => void;
  timeZone: string;
}) {
  const minutes = value !== "MANUAL" && value !== "TODAY";
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="min-w-0 text-sm">
        {label}
        <select
          className="mt-1 block h-10 max-w-full rounded-md border border-border bg-card px-2"
          value={minutes ? "MINUTES" : value}
          onChange={(event) =>
            onChange(
              event.target.value === "MINUTES"
                ? "30"
                : (event.target.value as AvailabilityDuration),
            )
          }
        >
          <option value="MINUTES">Minutes</option>
          <option value="TODAY">Until midnight ({timeZone})</option>
          <option value="MANUAL">Until manually restored</option>
        </select>
      </label>
      {minutes && (
        <label className="text-sm">
          Minutes
          <input
            aria-label={`${label} minutes`}
            type="number"
            min={1}
            max={MAX_MARKETPLACE_DURATION_MINUTES}
            step={1}
            className="mt-1 block h-10 w-28 rounded-md border border-border bg-card px-2"
            value={value}
            onChange={(event) => onChange(event.target.value as AvailabilityDuration)}
          />
        </label>
      )}
    </div>
  );
}
