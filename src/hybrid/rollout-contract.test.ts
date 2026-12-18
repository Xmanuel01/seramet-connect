import { describe, expect, it } from "vitest";
import {
  emptyRollout,
  hybridCapabilities,
  isReservedHybridFlag,
  phaseOneStatus,
  requestedCapabilities,
  rolloutUpdateSchema,
  type PersistedRollout,
} from "./rollout-contract";

const scope = { tenantId: "restaurant-a", branchId: "branch-a", deviceId: "device-a" };
const policy: PersistedRollout = {
  tenantId: scope.tenantId,
  enabled: true,
  policy: {
    protocolVersion: 1,
    revision: 1,
    rules: [
      { capability: "companion", enabled: true },
      { capability: "companion", branchId: "branch-b", enabled: false },
      { capability: "local-cache", branchId: "branch-a", deviceId: "device-a", enabled: true },
      { capability: "offline-sales", branchId: "branch-a", enabled: false },
      { capability: "offline-sales", branchId: "branch-a", deviceId: "device-a", enabled: true },
    ],
  },
};

describe("versioned hybrid rollout contract", () => {
  it("defaults every capability to denied without an existing record", () => {
    expect(Object.values(requestedCapabilities(emptyRollout(scope.tenantId), scope))).toEqual(
      hybridCapabilities.map(() => false),
    );
  });
  it("applies explicit deny across matching scopes and isolates devices, branches and tenants", () => {
    expect(requestedCapabilities(policy, scope)).toMatchObject({
      companion: true,
      "local-cache": true,
      "offline-sales": false,
    });
    expect(requestedCapabilities(policy, { ...scope, deviceId: "device-b" })["local-cache"]).toBe(
      false,
    );
    expect(requestedCapabilities(policy, { ...scope, branchId: "branch-b" }).companion).toBe(false);
    expect(requestedCapabilities(policy, { ...scope, deviceId: undefined })["local-cache"]).toBe(
      false,
    );
    expect(
      Object.values(requestedCapabilities(policy, { ...scope, tenantId: "restaurant-b" })),
    ).not.toContain(true);
    expect(
      Object.values(requestedCapabilities({ ...policy, enabled: false }, scope)),
    ).not.toContain(true);
  });
  it("never grants effective execution in phase one even when policy requests it", () => {
    const status = phaseOneStatus(policy, scope);
    expect(status.mode).toBe("cloud");
    expect(status.capabilities.every((entry) => !entry.effective)).toBe(true);
    expect(status.capabilities.find((entry) => entry.capability === "companion")).toMatchObject({
      requested: true,
      effective: false,
      reason: "IMPLEMENTATION_NOT_RELEASED",
    });
  });
  it("rejects invalid, ambiguous and unknown policy input", () => {
    const input = {
      expectedRevision: 0,
      enabled: true,
      reason: "Controlled pilot",
      rules: policy.policy.rules,
    };
    expect(rolloutUpdateSchema.safeParse(input).success).toBe(true);
    for (const rules of [
      [{ capability: "unknown", enabled: true }],
      [{ capability: "companion", deviceId: "device-a", enabled: true }],
      [{ capability: "companion", branchId: " branch-a", enabled: true }],
      [
        { capability: "companion", enabled: true },
        { capability: "companion", enabled: false },
      ],
      [{ capability: "companion", enabled: true, unexpected: "value" }],
    ])
      expect(rolloutUpdateSchema.safeParse({ ...input, rules }).success).toBe(false);
    expect(
      rolloutUpdateSchema.safeParse({ ...input, expectedRevision: Number.MAX_SAFE_INTEGER })
        .success,
    ).toBe(false);
    expect(rolloutUpdateSchema.safeParse({ ...input, reason: " " }).success).toBe(false);
    expect(rolloutUpdateSchema.safeParse({ ...input, extra: true }).success).toBe(false);
    expect(isReservedHybridFlag(" HYBRID.rollout.v1 ")).toBe(true);
    expect(isReservedHybridFlag("payments.provider")).toBe(false);
  });
});
