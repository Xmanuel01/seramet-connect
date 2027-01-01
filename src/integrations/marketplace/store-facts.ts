import type { D1Database } from "@/server/database/d1";
import { readPricingRules } from "@/server/menu-catalog-read";
import type { VatRule } from "@/lib/vat-rules";

/** What an app needs about a branch besides its dishes: when it is open, and its VAT. */
export type StoreFacts = { hours: StoreHours[]; taxRules: VatRule[] };
export type StoreHours = { dayOfWeek: string; startTime: string; endTime: string };
export type StoreFactsReader = (tenantId: string, branchId: string) => Promise<StoreFacts>;

const weekDays = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;
const timeOfDay = /^([01]\d|2[0-3]):[0-5]\d$/;

/** One day as Setup saves it, as the guest profile does ([open, close]), or as a template does. */
function dayPeriods(entry: unknown) {
  const entries: unknown[] =
    Array.isArray(entry) && typeof entry[0] === "string"
      ? [{ open: entry[0], close: entry[1] }]
      : Array.isArray(entry)
        ? entry
        : [entry];
  return entries.flatMap((value) => {
    const period = (value ?? {}) as Record<string, unknown>;
    const open = period["open"] ?? period["opensAt"];
    const close = period["close"] ?? period["closesAt"];
    return period["closed"] !== true &&
      typeof open === "string" &&
      typeof close === "string" &&
      timeOfDay.test(open) &&
      timeOfDay.test(close)
      ? [{ open, close }]
      : [];
  });
}

/**
 * A branch's saved opening hours as one day's periods each. Closing at or before the opening
 * time means trading past midnight, so the rest belongs to the next day.
 */
export function storeHours(saved: unknown): StoreHours[] {
  const days = saved && typeof saved === "object" ? (saved as Record<string, unknown>) : {};
  const hours: StoreHours[] = [];
  weekDays.forEach((day, index) => {
    for (const { open, close } of dayPeriods(days[day])) {
      if (close > open) {
        hours.push({ dayOfWeek: day, startTime: open, endTime: close });
        continue;
      }
      hours.push({ dayOfWeek: day, startTime: open, endTime: "23:59" });
      if (close > "00:00")
        hours.push({
          dayOfWeek: weekDays[(index + 1) % weekDays.length]!,
          startTime: "00:00",
          endTime: close,
        });
    }
  });
  return hours;
}

export function createStoreFactsReader(database?: D1Database): StoreFactsReader {
  if (!database) return async () => ({ hours: [], taxRules: [] });
  return async (tenantId, branchId) => {
    const [profile, taxRules] = await Promise.all([
      database
        .prepare(
          "SELECT operating_hours_json FROM branch_operating_profiles WHERE tenant_id=? AND branch_id=?",
        )
        .bind(tenantId, branchId)
        .first<{ operating_hours_json: string | null }>(),
      readPricingRules(database, { tenantId, branchId }),
    ]);
    let saved: unknown;
    try {
      saved = JSON.parse(profile?.operating_hours_json ?? "{}");
    } catch {
      saved = {};
    }
    return { hours: storeHours(saved), taxRules };
  };
}
