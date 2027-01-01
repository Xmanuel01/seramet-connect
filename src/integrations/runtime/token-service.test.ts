import { expect, it, vi } from "vitest";
import type { ProviderToken } from "@/integrations/runtime/models";
import { ProviderTokenService } from "@/integrations/runtime/token-service";

const token = (accessToken: string): ProviderToken => ({
  connectionId: "uber",
  accessToken,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
});

it("signs in once for many requests and server instances", async () => {
  const saved = new Map<string, ProviderToken>();
  const store = {
    read: async (key: string) => saved.get(key),
    write: async (key: string, value: ProviderToken) => void saved.set(key, value),
  };
  const acquire = vi.fn(async () => token("first"));
  const instance = new Map<string, ProviderToken>();
  // Every background message builds its own service, as the worker does.
  for (let message = 0; message < 200; message += 1)
    await new ProviderTokenService(instance, store).getValidToken("uber", acquire);
  await new ProviderTokenService(new Map(), store).getValidToken("uber", acquire);
  expect(acquire).toHaveBeenCalledTimes(1);

  // A sign-in the provider refused is replaced, not read back from the store.
  const service = new ProviderTokenService(instance, store);
  service.invalidate("uber");
  const next = await service.getValidToken("uber", async () => token("second"));
  expect(next.accessToken).toBe("second");
  expect(saved.get("uber")?.accessToken).toBe("second");
});

it("still signs in when the store can't be reached", async () => {
  const down = async () => Promise.reject(new Error("storage down"));
  const service = new ProviderTokenService(new Map(), { read: down, write: down });
  expect((await service.getValidToken("uber", async () => token("ok"))).accessToken).toBe("ok");
});
