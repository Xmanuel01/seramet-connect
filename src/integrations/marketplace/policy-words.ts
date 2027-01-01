import type { MarketplacePolicy } from "@/integrations/marketplace/policies";

/** How long, in the words staff use. Lengths that aren't listed can be typed. */
export function durationWords(value: string, words: { today: string; manual: string }) {
  if (value === "TODAY") return words.today;
  if (value === "MANUAL") return words.manual;
  const minutes = Number(value);
  if (minutes >= 60 && minutes % 60 === 0)
    return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

export const pauseWords = { today: "Until midnight", manual: "Until I open it" };
export const dishWords = { today: "Until midnight", manual: "Until I put it back" };
export const unknownDish: Record<string, string> = {
  MANAGER_REVIEW: "Ask a manager",
  AUTO_REJECT: "Reject the order",
  USE_EXTERNAL_DESCRIPTION: "Use the app's name",
};
export const orderApi: Record<string, string> = {
  DELIVERY: "Order Fulfillment",
  EATS_POS: "Eats POS",
};

/** Each setting's name and how its value reads, for the page and for the record of changes. */
export const policyFields: Record<keyof MarketplacePolicy, [string, (value: unknown) => string]> = {
  defaultPrepMinutes: ["Cooking time (minutes)", String],
  defaultPauseDuration: ["Pause for", (value) => durationWords(String(value), pauseWords)],
  unmappedItemPolicy: ["Unknown dish", (value) => unknownDish[String(value)] ?? "Not set"],
  defaultUnavailableDuration: [
    "Dish sold out for",
    (value) => durationWords(String(value), dishWords),
  ],
  maximumPrepMinutes: ["Longest cooking time (minutes)", String],
  slaWarningMinutes: ["Warn when not accepted after (minutes)", String],
  defaultPauseDelayMinutes: ["Pause starts after (minutes)", String],
  uberOrderApi: ["Uber order API", (value) => orderApi[String(value)] ?? "Not set"],
};

/** The audit record names what changed, so nobody has to type a reason. */
export function policyChanges(before: MarketplacePolicy, after: MarketplacePolicy) {
  return (Object.keys(policyFields) as (keyof MarketplacePolicy)[])
    .filter((key) => before[key] !== after[key])
    .map((key) => {
      const [label, words] = policyFields[key];
      return `${label}: ${words(before[key])} to ${words(after[key])}`;
    });
}
