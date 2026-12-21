import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingPosCommand,
  forgetUnconfirmedHubCommand,
  pendingCommandTarget,
  rememberUnconfirmedHubCommand,
  UNCONFIRMED_HUB_COMMAND_TTL_MS,
  unconfirmedHubCommandKey,
  setPendingPosCommandTarget,
  updatePendingPosCommandRevision,
  preparePosCommand,
  readPendingPosCommand,
} from "./pos-command-recovery";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const records = new Map<string, string>();
  vi.stubGlobal("window", {
    sessionStorage: {
      getItem: (key: string) => records.get(key) ?? null,
      setItem: (key: string, value: string) => records.set(key, value),
      removeItem: (key: string) => records.delete(key),
    },
  });
  return records;
}
const draft = (id: string, quantity = 1) => ({
  draft: { lines: [{ id, productId: "meal", quantity }], customerContact: "not-stored" },
});

describe("uncertain POS command recovery", () => {
  it("reuses the exact command and original line identity after a remount", async () => {
    const records = fixture();
    const first = await preparePosCommand(
      "tenant:branch:actor:device",
      "upsertAndSendKitchen",
      draft("meal-one"),
      4,
    );
    const retry = await preparePosCommand(
      "tenant:branch:actor:device",
      "upsertAndSendKitchen",
      draft("meal-two"),
      5,
    );
    expect(retry.resumed).toBe(true);
    expect(retry.pending).toEqual(first.pending);
    expect(retry.payload).toEqual(first.payload);
    expect([...records.values()].join("")).not.toContain("not-stored");
  });
  it("keeps the original key, digest and line IDs when a refused retry advances revision", async () => {
    fixture();
    const scope = "tenant:branch:actor:device";
    const first = await preparePosCommand(scope, "upsertAndSendKitchen", draft("meal-one"), 4);
    const retry = await preparePosCommand(scope, "upsertAndSendKitchen", draft("meal-two"), 7);
    expect(retry.pending.revision).toBe(4);
    expect(() => updatePendingPosCommandRevision(scope, "another-key", 7)).toThrow();
    updatePendingPosCommandRevision(scope, retry.pending.key, 7);
    const next = await preparePosCommand(scope, "upsertAndSendKitchen", draft("meal-three"), 8);
    expect(next.pending).toEqual({ ...first.pending, revision: 7 });
    expect(next.payload).toEqual(first.payload);
  });
  it("serializes competing preparations in the same tab", async () => {
    fixture();
    const scope = "tenant:branch:actor:device";
    const [one, two] = await Promise.all([
      preparePosCommand(scope, "upsertAndSendKitchen", draft("meal-one"), 4),
      preparePosCommand(scope, "upsertAndSendKitchen", draft("meal-two"), 4),
    ]);
    expect(one.pending.key).toBe(two.pending.key);
    expect(one.payload).toEqual(two.payload);
  });
  it("blocks a changed cart and isolates another branch", async () => {
    fixture();
    const scope = "tenant:west:actor:device";
    const first = await preparePosCommand(scope, "upsertAndSendKitchen", draft("meal-one"), 4);
    await expect(
      preparePosCommand(scope, "upsertAndSendKitchen", draft("meal-two", 2), 4),
    ).rejects.toThrow(/cart has changed/);
    expect(readPendingPosCommand("tenant:east:actor:device")).toBeNull();
    clearPendingPosCommand(scope, "wrong-key");
    expect(readPendingPosCommand(scope)).toEqual(first.pending);
    clearPendingPosCommand(scope, first.pending.key);
    expect(readPendingPosCommand(scope)).toBeNull();
  });
  it("remembers where an unconfirmed command was sent and never moves it", async () => {
    const records = fixture();
    const scope = "tenant:west:actor:device";
    const first = await preparePosCommand(scope, "upsertAndSendKitchen", draft("meal-one"), 4);
    // Markers written before the hub existed were sent to the cloud.
    expect(pendingCommandTarget(first.pending)).toBe("CLOUD");
    setPendingPosCommandTarget(scope, first.pending.key, "LOCAL");
    const resumed = await preparePosCommand(scope, "upsertAndSendKitchen", draft("meal-one"), 4);
    expect(resumed.resumed).toBe(true);
    expect(pendingCommandTarget(resumed.pending)).toBe("LOCAL");
    expect(() => setPendingPosCommandTarget(scope, first.pending.key, "CLOUD")).toThrow(
      /sent elsewhere/,
    );
    // A tampered target is not trusted.
    const [key, value] = [...records.entries()][0]!;
    records.set(key, JSON.stringify({ ...JSON.parse(value), target: "ELSEWHERE" }));
    expect(() => readPendingPosCommand(scope)).toThrow(/manager review/);
  });
});

describe("unconfirmed hub commands", () => {
  const key = "command:00000000-0000-4000-8000-000000000001";
  const payment = { invoiceId: "inv-1", paymentMethodId: "cash", amountMinor: 50_000 };

  it("gives an identical retry the key of the send that got no answer", async () => {
    const records = fixture();
    expect(await unconfirmedHubCommandKey("scope", "applyConfiguredPayment", payment)).toBeNull();
    await rememberUnconfirmedHubCommand("scope", "applyConfiguredPayment", payment, key, 1_000);
    expect(
      await unconfirmedHubCommandKey("scope", "applyConfiguredPayment", { ...payment }, 2_000),
    ).toBe(key);
    // A different amount, action or till scope is a different command.
    expect(
      await unconfirmedHubCommandKey(
        "scope",
        "applyConfiguredPayment",
        { ...payment, amountMinor: 1 },
        2_000,
      ),
    ).toBeNull();
    expect(
      await unconfirmedHubCommandKey("other", "applyConfiguredPayment", payment, 2_000),
    ).toBeNull();
    // Only a digest of the command is kept, never the payment details.
    expect([...records.values()].join()).not.toContain("inv-1");
    await forgetUnconfirmedHubCommand("scope", "applyConfiguredPayment", payment);
    expect(
      await unconfirmedHubCommandKey("scope", "applyConfiguredPayment", payment, 2_000),
    ).toBeNull();
  });

  it("lets the key go after the retry window", async () => {
    fixture();
    await rememberUnconfirmedHubCommand("scope", "payOutRefund", payment, key, 0);
    expect(
      await unconfirmedHubCommandKey(
        "scope",
        "payOutRefund",
        payment,
        UNCONFIRMED_HUB_COMMAND_TTL_MS + 1,
      ),
    ).toBeNull();
  });
});
