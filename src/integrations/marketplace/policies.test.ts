import { afterEach, describe, expect, it, vi } from "vitest";
import { marketplacePolicySchema, pauseStart, type AvailabilityDuration } from "./policies";
import { parseMarketplaceConnectionConfig } from "./types";
import { restorationTime, visibleInOperationalDay } from "./operations-view";
import { startMarketplaceRefresh } from "./refresh";
import { availabilityTargets } from "./availability-scope";
import { marketplaceReadiness } from "./readiness";
import { testDeliveryDefinition } from "@/integrations/delivery/test-delivery-provider";
import type { IntegrationConnection } from "@/platform/types";
import type { IntegrationEvent, IntegrationOutbox } from "@/integrations/runtime/models";

const store = (id: string, configuration = {}): IntegrationConnection => ({
  id,
  tenantId: "tenant-a",
  branchId: "branch-a",
  providerId: testDeliveryDefinition.id,
  environment: "PRODUCTION",
  status: "ACTIVE",
  displayName: id,
  configuration,
  metadata: {},
  consecutiveFailures: 0,
  createdAt: "",
  updatedAt: "",
});

describe("HC-001 through HC-011 marketplace policies", () => {
  afterEach(() => vi.useRealTimers());
  it("HC-001/005/007 resolves independent stores, inherited defaults and clamped integer prep", () => {
    const a = parseMarketplaceConnectionConfig(
      store("a", { defaultPrepMinutes: 55, maximumPrepMinutes: 35, slaWarningMinutes: 11 })
        .configuration,
    );
    const b = parseMarketplaceConnectionConfig(
      store("b", { defaultPrepMinutes: 12, maximumPrepMinutes: 80 }).configuration,
    );
    expect([a.defaultPrepMinutes, b.defaultPrepMinutes]).toEqual([35, 12]);
    expect([a.slaWarningMinutes, b.slaWarningMinutes]).toEqual([11, 20]);
    expect(parseMarketplaceConnectionConfig({ defaultPrepMinutes: 2.5 }).defaultPrepMinutes).toBe(
      2,
    );
    expect(parseMarketplaceConnectionConfig({ defaultPrepMinutes: null }).defaultPrepMinutes).toBe(
      25,
    );
    expect(parseMarketplaceConnectionConfig({ maximumPrepMinutes: 0 }).defaultPrepMinutes).toBe(1);
    expect(
      parseMarketplaceConnectionConfig({ slaWarningMinutes: "invalid" }).slaWarningMinutes,
    ).toBe(20);
  });
  it("HC-002/003 keeps old connection defaults and reads custom saved durations", () => {
    expect(parseMarketplaceConnectionConfig({})).toMatchObject({
      defaultPauseDuration: "30",
      defaultPauseDelayMinutes: 0,
      defaultUnavailableDuration: "MANUAL",
    });
    expect(
      parseMarketplaceConnectionConfig({
        defaultPauseDuration: "47",
        defaultPauseDelayMinutes: 19,
        defaultUnavailableDuration: "92",
      }),
    ).toMatchObject({
      defaultPauseDuration: "47",
      defaultPauseDelayMinutes: 19,
      defaultUnavailableDuration: "92",
    });
    expect(
      parseMarketplaceConnectionConfig({ defaultPauseDuration: "-1" }).defaultPauseDuration,
    ).toBe("30");
  });
  it.each(["", "0", "-1", "1.5", "Infinity", "10081", "NaN"])(
    "HC-003/004 rejects invalid custom duration %s",
    (value) => {
      expect(() =>
        restorationTime(value as AvailabilityDuration, new Date(), "Africa/Nairobi"),
      ).toThrow();
    },
  );
  it("HC-004 uses elapsed custom minutes across DST and midnight at the scheduled start", () => {
    const start = pauseStart("95", new Date("2026-03-08T06:30:00Z"));
    expect(start.toISOString()).toBe("2026-03-08T08:05:00.000Z");
    expect(restorationTime("47", start, "America/New_York")).toBe("2026-03-08T08:52:00.000Z");
    expect(restorationTime("TODAY", new Date("2026-03-08T05:00:00Z"), "America/New_York")).toBe(
      "2026-03-09T04:00:00.000Z",
    );
    expect(
      restorationTime(
        "TODAY",
        pauseStart("120", new Date("2026-11-14T20:00:00Z")),
        "Africa/Nairobi",
      ),
    ).toBe("2026-11-15T21:00:00.000Z");
    for (const value of ["", "-1", "0.5", "10081"])
      expect(() => pauseStart(value, start)).toThrow();
  });
  it("HC-006 pauses both periodic tasks when hidden and clears both on cleanup", () => {
    vi.useFakeTimers();
    const sync = vi.fn(),
      clock = vi.fn(),
      visibility = { hidden: false };
    const stop = startMarketplaceRefresh(sync, clock, visibility);
    vi.advanceTimersByTime(30_000);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(clock).toHaveBeenCalledTimes(1);
    visibility.hidden = true;
    vi.advanceTimersByTime(60_000);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(clock).toHaveBeenCalledTimes(1);
    visibility.hidden = false;
    vi.advanceTimersByTime(30_000);
    expect(sync).toHaveBeenCalledTimes(4);
    expect(clock).toHaveBeenCalledTimes(2);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("HC-010 keeps active orders across midnight and exposes older closed orders only in History", () => {
    const now = new Date("2026-11-14T21:01:00Z"),
      before = "2026-11-14T20:59:00Z";
    expect(visibleInOperationalDay(true, before, now, "Africa/Nairobi", false)).toBe(false);
    expect(visibleInOperationalDay(true, before, now, "UTC", false)).toBe(true);
    expect(visibleInOperationalDay(false, before, now, "Africa/Nairobi", false)).toBe(true);
    expect(visibleInOperationalDay(true, before, now, "Africa/Nairobi", true)).toBe(true);
  });
  it("HC-011 targets one selected store unless bulk scope is explicitly enabled", () => {
    const connections = [
      store("a"),
      store("b"),
      { ...store("other-tenant"), tenantId: "other" },
      { ...store("other-branch"), branchId: "other" },
      { ...store("disabled"), status: "DISABLED" as const },
      store("off", { availabilitySyncEnabled: false }),
    ];
    const input = {
      connections,
      providers: [testDeliveryDefinition],
      tenantId: "tenant-a",
      branchId: "branch-a",
      selectedConnectionId: "a",
      allMarketplaces: false,
      resourceType: "ITEM" as const,
    };
    expect(availabilityTargets(input).map((row) => row.id)).toEqual(["a"]);
    expect(availabilityTargets({ ...input, allMarketplaces: true }).map((row) => row.id)).toEqual([
      "a",
      "b",
    ]);
    expect(availabilityTargets({ ...input, selectedConnectionId: "missing" })).toEqual([]);
    expect(
      availabilityTargets({
        ...input,
        providers: [{ ...testDeliveryDefinition, capabilities: [] }],
      }),
    ).toEqual([]);
  });
  it("HC-009 requires confirmed acceptance only when supported and never verifies simulations", () => {
    const diagnostics = {
      mappings: [],
      health: [],
      events: [
        {
          connectionId: "a",
          eventType: "ORDER_CREATED",
          status: "PROCESSED",
          externalResourceId: "order-1",
        },
      ] as IntegrationEvent[],
      outbox: [] as IntegrationOutbox[],
    };
    const orderStep = () =>
      marketplaceReadiness(store("a"), testDeliveryDefinition, diagnostics)[3];
    expect(orderStep()?.done).toBe(false);
    diagnostics.outbox.push({
      connectionId: "a",
      eventType: "ORDER_ACCEPTED",
      resourceId: "order-1",
      status: "PENDING",
    } as IntegrationOutbox);
    expect(orderStep()?.done).toBe(false);
    diagnostics.outbox[0]!.status = "PROCESSED";
    expect(orderStep()?.done).toBe(true);
    const receiptOnly = {
      ...testDeliveryDefinition,
      capabilities: testDeliveryDefinition.capabilities.filter((value) => value !== "ACCEPT_ORDER"),
    };
    expect(
      marketplaceReadiness(store("a"), receiptOnly, { ...diagnostics, outbox: [] })[3],
    ).toMatchObject({ label: "Verify order receipt", done: true });
    expect(
      marketplaceReadiness(store("a"), undefined, diagnostics).every((step) => !step.done),
    ).toBe(true);
    expect(
      marketplaceReadiness(
        { ...store("a"), metadata: { localSimulation: true } },
        testDeliveryDefinition,
        diagnostics,
      ).every((step) => !step.done),
    ).toBe(true);
  });
  it("HC-007 rejects invalid policy writes instead of silently clamping user input", () => {
    const policy = {
      defaultPrepMinutes: 25,
      maximumPrepMinutes: 90,
      slaWarningMinutes: 20,
      defaultPauseDuration: "30",
      defaultPauseDelayMinutes: 0,
      defaultUnavailableDuration: "MANUAL",
    };
    for (const patch of [
      { defaultPrepMinutes: 0 },
      { defaultPrepMinutes: 26, maximumPrepMinutes: 25 },
      { slaWarningMinutes: 1.5 },
      { defaultPauseDuration: "10081" },
      { defaultPauseDelayMinutes: -1 },
    ])
      expect(marketplacePolicySchema.safeParse({ ...policy, ...patch }).success).toBe(false);
  });
});
