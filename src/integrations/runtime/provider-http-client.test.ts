import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderHttpClient } from "@/integrations/runtime/provider-http-client";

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
