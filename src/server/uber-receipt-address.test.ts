import { expect, it, vi } from "vitest";
import type { AppReceipt } from "@/integrations/marketplace/app-receipt";
import { resolveUberReceiptAddress } from "./uber-receipt-address";

const receipt = {
  app: "Uber Eats",
  delivery: "RESTAURANT",
  customer: "Test Customer",
  phone: "+254700000000",
  phoneCode: "1234",
  instructions: "Call at the gate",
  addressIsComplete: false,
  mapUrl:
    "https://www.google.com/maps/search/?api=1&query=Delivery+address&query_place_id=sample-place",
} as AppReceipt;
const scope = { tenantId: "test-tenant", branchId: "test-branch" };
const enabled = {
  SERAMET_GOOGLE_PLACES_API_KEY: "test-key",
  SERAMET_GOOGLE_PLACES_RECEIPT_BRANCHES: "test-tenant/test-branch",
};
it("looks up only the place ID for an opted-in branch; does not mutate the receipt", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      displayName: { text: "Sample Court" },
      formattedAddress: "Test Road, Nairobi",
    }),
  );
  expect(await resolveUberReceiptAddress(receipt, scope, enabled, fetcher)).toEqual({
    name: "Sample Court",
    address: "Test Road, Nairobi",
  });
  expect(fetcher).toHaveBeenCalledWith(
    "https://places.googleapis.com/v1/places/sample-place",
    expect.objectContaining({
      headers: { "X-Goog-Api-Key": "test-key", "X-Goog-FieldMask": "displayName,formattedAddress" },
      redirect: "manual",
    }),
  );
  expect(JSON.stringify(fetcher.mock.calls)).not.toMatch(/Test Customer|254700|Call at the gate/);
  expect(receipt.address).toBeUndefined();
});

it("does not spend money for unconfigured branches, full addresses, app couriers or untrusted URLs", async () => {
  const fetcher = vi.fn<typeof fetch>();
  for (const [sample, settings] of [
    [receipt, {}],
    [receipt, { ...enabled, SERAMET_GOOGLE_PLACES_RECEIPT_BRANCHES: "other-tenant/test-branch" }],
    [{ ...receipt, address: "Test Road", addressIsComplete: true }, enabled],
    [{ ...receipt, delivery: "APP" }, enabled],
    [{ ...receipt, mapUrl: "https://example.com/?query_place_id=sample-place" }, enabled],
    [
      { ...receipt, mapUrl: "https://www.google.com/maps/search/?query_place_id=../unexpected" },
      enabled,
    ],
  ] as const) {
    expect(
      await resolveUberReceiptAddress(sample as AppReceipt, scope, settings, fetcher),
    ).toBeUndefined();
  }
  expect(fetcher).not.toHaveBeenCalled();
});
it("fails open for a network failure, refused request or missing address", async () => {
  const fetcher = vi.fn<typeof fetch>();
  fetcher.mockRejectedValueOnce(new Error("timeout"));
  fetcher.mockResolvedValueOnce(new Response(null, { status: 429 }));
  fetcher.mockResolvedValueOnce(Response.json({ displayName: { text: "No address" } }));
  for (let i = 0; i < 3; i++)
    expect(await resolveUberReceiptAddress(receipt, scope, enabled, fetcher)).toBeUndefined();
});

it("rejects a redirect without following it or using its response body", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    new Response(JSON.stringify({ formattedAddress: "Untrusted address" }), {
      status: 302,
      headers: { Location: "https://example.com/redirect" },
    }),
  );
  expect(await resolveUberReceiptAddress(receipt, scope, enabled, fetcher)).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledWith(
    "https://places.googleapis.com/v1/places/sample-place",
    expect.objectContaining({ redirect: "manual" }),
  );
});
