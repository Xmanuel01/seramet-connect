import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MARKETPLACE_ATTENTION_BACKSTOP_MS,
  watchMarketplaceAttention,
} from "@/hooks/marketplace-attention-watch";

describe("marketplace order alerts", () => {
  let events: EventTarget;
  let page: EventTarget & { visibilityState: DocumentVisibilityState };
  let reads: number;
  let stop: () => void;
  const live = (topic: string) =>
    events.dispatchEvent(new CustomEvent("seramet:realtime", { detail: { topic } }));

  beforeEach(() => {
    vi.useFakeTimers();
    events = new EventTarget();
    page = Object.assign(new EventTarget(), { visibilityState: "visible" as const });
    reads = 0;
    stop = watchMarketplaceAttention(
      () => {
        reads += 1;
      },
      { events, page: page as unknown as Document },
    );
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it("reads once on open, then only every minute while nothing happens", () => {
    expect(reads).toBe(1);
    vi.advanceTimersByTime(59_000);
    expect(reads).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(reads).toBe(2);
    expect(MARKETPLACE_ATTENTION_BACKSTOP_MS).toBe(60_000);
  });

  it("reads once shortly after a burst of transaction events", () => {
    live("transactions");
    live("transactions");
    live("transactions");
    vi.advanceTimersByTime(1_000);
    expect(reads).toBe(2);
    // Other topics don't move the waiting orders.
    live("intelligence");
    vi.advanceTimersByTime(5_000);
    expect(reads).toBe(2);
  });

  it("follows the fallback refresh when live events are down", () => {
    events.dispatchEvent(new CustomEvent("seramet:refresh"));
    vi.advanceTimersByTime(1_000);
    expect(reads).toBe(2);
  });

  it("reads nothing while hidden and catches up when shown", () => {
    live("transactions");
    page.visibilityState = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
    live("transactions");
    vi.advanceTimersByTime(3 * MARKETPLACE_ATTENTION_BACKSTOP_MS);
    expect(reads).toBe(1);
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    expect(reads).toBe(2);
  });

  it("still hears live events on a minimised till", () => {
    stop();
    page.visibilityState = "hidden";
    const load = vi.fn();
    stop = watchMarketplaceAttention(load, { events, page }, { liveWhileHidden: true });
    live("transactions");
    vi.advanceTimersByTime(1_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("defers initial reads when mounted in the background", () => {
    stop();
    page.visibilityState = "hidden";
    const load = vi.fn();
    stop = watchMarketplaceAttention(load, { events, page });
    vi.advanceTimersByTime(MARKETPLACE_ATTENTION_BACKSTOP_MS);
    expect(load).not.toHaveBeenCalled();
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("stops reading once closed", () => {
    stop();
    live("transactions");
    vi.advanceTimersByTime(3 * MARKETPLACE_ATTENTION_BACKSTOP_MS);
    expect(reads).toBe(1);
  });
});
