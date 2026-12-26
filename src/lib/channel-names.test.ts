import { describe, expect, it } from "vitest";
import { channelName, paymentStatusLabel } from "./channel-names";

const channels = [
  { code: "UBER", displayName: "Uber Eats" },
  { code: "GLOVO", displayName: "Glovo" },
];

describe("channel names", () => {
  it("uses the restaurant's own channel name", () => {
    expect(channelName(channels, "UBER")).toBe("Uber Eats");
    expect(channelName(channels, "glovo")).toBe("Glovo");
  });

  it("falls back to plain words for an unknown code", () => {
    expect(channelName(channels, "DINE_IN")).toBe("Dine in");
    expect(channelName(channels, undefined)).toBe("");
  });

  it("names the app that owes the money", () => {
    expect(paymentStatusLabel("PROVIDER_RECEIVABLE", "Uber Eats")).toBe("Uber Eats receivable");
    expect(paymentStatusLabel("PROVIDER_RECEIVABLE")).toBe("App receivable");
    expect(paymentStatusLabel("UNPAID", "Glovo")).toBe("Not paid");
  });
});
