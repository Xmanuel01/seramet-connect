import { describe, expect, it } from "vitest";
import {
  acknowledgementSchema,
  adaptivePollDelayMs,
  classifyCursor,
  localCommandEnvelopeSchema,
  registrationSchema,
  retentionFloor,
  retryDelayMs,
  scheduleFailure,
  syncLimits,
  syncRuntimePolicy,
} from "./sync-protocol";

describe("hybrid sync protocol rules", () => {
  it("classifies cursors against the head and retained history", () => {
    expect(classifyCursor({ after: 5, head: 5, oldestRetained: null })).toEqual({ kind: "ok" });
    expect(classifyCursor({ after: 6, head: 5, oldestRetained: 1 })).toEqual({ kind: "ahead" });
    expect(classifyCursor({ after: 2, head: 9, oldestRetained: 3 })).toEqual({ kind: "ok" });
    expect(classifyCursor({ after: 1, head: 9, oldestRetained: 3 })).toEqual({
      kind: "expired",
      oldestRetained: 3,
    });
    // Everything after the cursor was pruned: the consumer must resynchronise.
    expect(classifyCursor({ after: 1, head: 9, oldestRetained: null })).toMatchObject({
      kind: "expired",
    });
  });

  it("backs off exponentially with jitter inside the cap", () => {
    expect(retryDelayMs(1, { random: () => 0 })).toBe(500);
    expect(retryDelayMs(1, { random: () => 0.999 })).toBeLessThan(1_000);
    expect(retryDelayMs(4, { random: () => 0 })).toBe(4_000);
    expect(retryDelayMs(60, { random: () => 0.999 })).toBeLessThanOrEqual(15 * 60_000);
    const spread = new Set(Array.from({ length: 20 }, () => retryDelayMs(6)));
    expect(spread.size).toBeGreaterThan(1);
  });

  it("polls at once while pages remain and backs off while idle", () => {
    expect(adaptivePollDelayMs({ hasMore: true, received: 500, idlePolls: 0 })).toBe(0);
    expect(adaptivePollDelayMs({ hasMore: false, received: 3, idlePolls: 9 })).toBe(5_000);
    expect(adaptivePollDelayMs({ hasMore: false, received: 0, idlePolls: 0 })).toBe(5_000);
    expect(adaptivePollDelayMs({ hasMore: false, received: 0, idlePolls: 3 })).toBe(40_000);
    expect(adaptivePollDelayMs({ hasMore: false, received: 0, idlePolls: 50 })).toBe(5 * 60_000);
  });

  it("keeps events the slowest installation or an open failure still needs", () => {
    expect(
      retentionFloor({ head: 100, activeCheckpoints: [], oldestUnresolvedFailure: null }),
    ).toBe(100);
    expect(
      retentionFloor({ head: 100, activeCheckpoints: [80, 40], oldestUnresolvedFailure: null }),
    ).toBe(40);
    expect(
      retentionFloor({ head: 100, activeCheckpoints: [80], oldestUnresolvedFailure: 12 }),
    ).toBe(11);
    expect(retentionFloor({ head: 0, activeCheckpoints: [], oldestUnresolvedFailure: null })).toBe(
      0,
    );
  });

  it("retries a failing event with backoff and quarantines it at the attempt limit", () => {
    const now = new Date("2026-12-19T00:00:00Z");
    const first = scheduleFailure({ previousAttempts: 0, now, random: () => 0 });
    expect(first).toMatchObject({ attempts: 1, status: "RETRYING" });
    expect(Date.parse(first.nextRetryAt!)).toBeGreaterThan(now.getTime());
    const last = scheduleFailure({
      previousAttempts: syncLimits.maxEventAttempts - 1,
      now,
    });
    expect(last).toEqual({
      attempts: syncLimits.maxEventAttempts,
      status: "QUARANTINED",
      nextRetryAt: null,
    });
  });

  it("bounds environment overrides and falls back to documented defaults", () => {
    expect(syncRuntimePolicy({})).toEqual({
      minRetentionHours: 72,
      maxRetentionDays: 30,
      credentialDays: 90,
    });
    expect(
      syncRuntimePolicy({
        HYBRID_SYNC_MIN_RETENTION_HOURS: "12",
        HYBRID_SYNC_MAX_RETENTION_DAYS: "9999",
        HYBRID_SYNC_CREDENTIAL_DAYS: "abc",
      }),
    ).toEqual({ minRetentionHours: 12, maxRetentionDays: 30, credentialDays: 90 });
  });

  it("validates request bodies strictly", () => {
    expect(acknowledgementSchema.parse({ checkpoint: 3 })).toEqual({
      checkpoint: 3,
      failures: [],
      resolved: [],
    });
    expect(
      acknowledgementSchema.safeParse({
        checkpoint: 3,
        failures: [{ sequence: 2, code: "customer Jane said no" }],
      }).success,
    ).toBe(false);
    expect(acknowledgementSchema.safeParse({ checkpoint: -1 }).success).toBe(false);
    expect(acknowledgementSchema.safeParse({ checkpoint: 1, tenantId: "x" }).success).toBe(false);
    expect(
      registrationSchema.safeParse({
        hardwareDeviceId: "d",
        registrationKey: "short",
        protocolVersion: 1,
      }).success,
    ).toBe(false);
    expect(
      localCommandEnvelopeSchema.safeParse({
        commandId: crypto.randomUUID(),
        deviceId: "d",
        localSequence: 1,
        protocolVersion: 1,
        authorityEpoch: 0,
        expectedRevision: 0,
        action: "upsertOrderDraft",
        payloadHash: "a".repeat(64),
        committedLocallyAt: new Date().toISOString(),
      }).success,
    ).toBe(true);
  });
});
