import { describe, expect, it } from "vitest";
import { marketplacePolicySchema } from "./policies";
import { durationWords, pauseWords, policyChanges } from "./policy-words";

describe("store settings in plain words", () => {
  it("names how long", () => {
    expect(durationWords("1", pauseWords)).toBe("1 minute");
    expect(durationWords("45", pauseWords)).toBe("45 minutes");
    expect(durationWords("60", pauseWords)).toBe("1 hour");
    expect(durationWords("240", pauseWords)).toBe("4 hours");
    expect(durationWords("TODAY", pauseWords)).toBe("Until midnight");
    expect(durationWords("MANUAL", pauseWords)).toBe("Until I open it");
  });

  it("records what was changed, from what to what", () => {
    const before = marketplacePolicySchema.parse({
      defaultPrepMinutes: 17,
      maximumPrepMinutes: 90,
      slaWarningMinutes: 10,
      defaultPauseDuration: "30",
      defaultPauseDelayMinutes: 0,
      defaultUnavailableDuration: "MANUAL",
      unmappedItemPolicy: "MANAGER_REVIEW",
    });
    expect(policyChanges(before, before)).toEqual([]);
    expect(
      policyChanges(before, { ...before, defaultPrepMinutes: 5, defaultPauseDuration: "60" }),
    ).toEqual(["Cooking time (minutes): 17 to 5", "Pause for: 30 minutes to 1 hour"]);
  });
});
