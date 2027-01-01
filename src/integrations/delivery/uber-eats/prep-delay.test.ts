import { describe, expect, it } from "vitest";
import { uberPrepDelayBody } from "@/integrations/delivery/uber-eats/adapter";

describe("Uber busy mode request", () => {
  it("sends the extra time and how long it lasts, and zero to end it", () => {
    expect(uberPrepDelayBody({ extraMinutes: 15, durationMinutes: 60 })).toEqual({
      delay_config: { delay_duration: 3600, additional_prep_time: 900 },
    });
    expect(uberPrepDelayBody(null)).toEqual({
      delay_config: { delay_duration: 0, additional_prep_time: 0 },
    });
  });
});
