import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderHttpClient, providerReason } from "@/integrations/runtime/provider-http-client";

const logger = { write: () => undefined };

describe("ProviderHttpClient default fetch", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("calls the global fetch unbound, as Cloudflare Workers requires", async () => {
    // Workers throws "Illegal invocation" when fetch runs with `this` set to another object.
    const calls: string[] = [];
    vi.stubGlobal("fetch", function (this: unknown, input: URL | RequestInfo) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      calls.push(String(input));
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    });
    const response = await new ProviderHttpClient(logger).request<{ ok: boolean }>({
      tenantId: "tenant",
      connectionId: "connection",
      providerId: "provider",
      environment: "SANDBOX",
      operation: "get-order",
      correlationId: "correlation",
      baseUrls: { SANDBOX: "https://test-api.example.com", PRODUCTION: "https://api.example.com" },
      path: "/v2/eats/order/order-1",
    });
    expect(response.data).toEqual({ ok: true });
    expect(calls).toEqual(["https://test-api.example.com/v2/eats/order/order-1"]);
  });
});

describe("ProviderHttpClient refusals", () => {
  const refuse = (status: number, body: string) => {
    const fetcher = () => Promise.resolve(new Response(body, { status }));
    return new ProviderHttpClient(logger, fetcher).request({
      tenantId: "tenant",
      connectionId: "connection",
      providerId: "provider",
      environment: "SANDBOX",
      operation: "update-ready-time",
      correlationId: "correlation",
      baseUrls: { SANDBOX: "https://test-api.example.com", PRODUCTION: "https://api.example.com" },
      path: "/v1/delivery/order/order-1/update-ready-time",
      method: "POST",
    });
  };

  it("keeps the provider's own reason for a refused request", async () => {
    await expect(
      refuse(
        400,
        JSON.stringify({ code: "invalid_request", message: "ready time is outside the window" }),
      ),
    ).rejects.toMatchObject({
      code: "HTTP_400",
      retryable: false,
      message: "Provider returned HTTP 400: invalid_request: ready time is outside the window",
    });
  });

  it("still names the status when the provider gives no reason", async () => {
    await expect(refuse(400, "")).rejects.toMatchObject({
      message: "Provider returned HTTP 400",
    });
    await expect(refuse(404, "<html><body>Not found</body></html>")).rejects.toMatchObject({
      message: "Provider returned HTTP 404",
    });
  });

  it("reads a nested error and masks contact details and long numbers", () => {
    expect(
      providerReason({
        error: { code: "BAD_REQUEST", message: "Customer jane@example.com on +254 712 345 678" },
      }),
    ).toBe("BAD_REQUEST: Customer [email] on [number]");
    expect(providerReason({ message: "x".repeat(400) })).toHaveLength(200);
    const repeated = { code: "conflict", message: "Conflict: order already accepted" };
    expect(providerReason(repeated)).toBe("Conflict: order already accepted");
    expect(providerReason(["not", "a", "reason"])).toBeUndefined();
  });
});
