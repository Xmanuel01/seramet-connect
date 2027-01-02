import { afterEach, describe, expect, it, vi } from "vitest";
import { crmRequest } from "./use-crm";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("crmRequest", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("renews an expired sign-in and sends the request again", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(401, { message: "Bearer authentication required" }))
      .mockResolvedValueOnce(json(200, { ok: true }))
      .mockResolvedValueOnce(json(200, { orders: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      crmRequest("/api/seramet/guest-admin/order-review?branchId=b1", {
        "x-seramet-branch-id": "b1",
      }),
    ).resolves.toEqual({ orders: [] });
    expect(fetchMock.mock.calls[1]![0]).toBe("/api/seramet/public/auth/refresh");
    expect(fetchMock.mock.calls[2]![0]).toBe("/api/seramet/guest-admin/order-review?branchId=b1");
    expect(fetchMock.mock.calls[2]![1]).toMatchObject({
      credentials: "same-origin",
      headers: { "x-seramet-branch-id": "b1" },
    });
  });

  it("still reports other errors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(403, { message: "Not allowed" })));
    await expect(crmRequest("/api/x", {})).rejects.toThrow("Not allowed");
  });
});
