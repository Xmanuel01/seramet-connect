import { describe, expect, it } from "vitest";
import server from "@/server";
import {
  API_DEFAULT_CACHE_CONTROL,
  HTML_DEFAULT_CACHE_CONTROL,
  applyDefaultCachePolicy,
} from "@/server/cache-policy";

describe("default cache policy by data class", () => {
  it("never lets an API response without its own policy be cached", () => {
    const headers = applyDefaultCachePolicy(
      new Headers({ "content-type": "application/pdf" }),
      true,
    );
    expect(headers.get("cache-control")).toBe(API_DEFAULT_CACHE_CONTROL);
  });

  it("keeps a handler's explicit public policy, such as a guest menu", () => {
    const headers = applyDefaultCachePolicy(
      new Headers({ "cache-control": "public, max-age=60, stale-while-revalidate=30" }),
      true,
    );
    expect(headers.get("cache-control")).toBe("public, max-age=60, stale-while-revalidate=30");
  });

  it("revalidates every HTML document and leaves other page responses alone", () => {
    expect(
      applyDefaultCachePolicy(
        new Headers({ "content-type": "text/html; charset=utf-8" }),
        false,
      ).get("cache-control"),
    ).toBe(HTML_DEFAULT_CACHE_CONTROL);
    expect(
      applyDefaultCachePolicy(new Headers({ "content-type": "image/png" }), false).get(
        "cache-control",
      ),
    ).toBeNull();
  });

  it("applies to API rejections built without a cache header", async () => {
    const response = await server.fetch(
      new Request("http://localhost/api/seramet/transactions/mutate", {
        method: "POST",
        headers: { origin: "https://untrusted.example" },
        body: "malformed JSON",
      }),
      { SERAMET_ENVIRONMENT: "production" },
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe(API_DEFAULT_CACHE_CONTROL);
  });
});
