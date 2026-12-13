import { describe, expect, it } from "vitest";
import { readWorkerVersion } from "./deployment-identity";

describe("deployed Worker version identity", () => {
  it("reports the serving Cloudflare version", () => {
    expect(
      readWorkerVersion({ id: "abc-123", tag: "v40", timestamp: "2026-12-13T10:00:00Z" }),
    ).toEqual({ id: "abc-123", tag: "v40", timestamp: "2026-12-13T10:00:00Z" });
  });

  it.each([undefined, null, "abc", {}, { id: "" }, { id: 7 }])(
    "reports nothing when the binding is missing or malformed: %j",
    (binding) => {
      expect(readWorkerVersion(binding)).toBeNull();
    },
  );
});
