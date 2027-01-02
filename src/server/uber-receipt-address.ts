import type { AppReceipt } from "@/integrations/marketplace/app-receipt";
import type { SerametEnv } from "@/lib/seramet-auth";

type Scope = { tenantId: string; branchId: string };
type Place = { name?: string; address: string };
type AddressEnv = Pick<
  SerametEnv,
  "SERAMET_GOOGLE_PLACES_API_KEY" | "SERAMET_GOOGLE_PLACES_RECEIPT_BRANCHES"
>;

/**
 * Only an explicitly enabled merchant-delivery receipt may look up its own Google Place ID.
 * No contact details, order ID, or delivery instructions are sent. Never persist the response
 * in order metadata or a cache. The allowlist is set after billing and print-use licensing review.
 */
export async function resolveUberReceiptAddress(
  receipt: AppReceipt,
  scope: Scope,
  env: AddressEnv,
  fetcher: typeof fetch = fetch,
): Promise<Place | undefined> {
  const key = env.SERAMET_GOOGLE_PLACES_API_KEY?.trim();
  const enabled = env.SERAMET_GOOGLE_PLACES_RECEIPT_BRANCHES?.split(",").map((entry) =>
    entry.trim(),
  );
  if (
    !key ||
    !enabled?.includes(`${scope.tenantId}/${scope.branchId}`) ||
    receipt.app !== "Uber Eats" ||
    receipt.delivery !== "RESTAURANT" ||
    !receipt.mapUrl ||
    receipt.addressIsComplete === true ||
    (receipt.address && receipt.addressIsComplete !== false)
  )
    return undefined;

  try {
    // Accept only the exact maps format produced by uberDropOff; never request a URL from a receipt.
    const map = new URL(receipt.mapUrl);
    const id = map.searchParams.get("query_place_id");
    if (
      map.origin !== "https://www.google.com" ||
      map.pathname !== "/maps/search/" ||
      !id ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(id)
    )
      return undefined;
    const response = await fetcher(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(id)}`,
      {
        method: "GET",
        headers: {
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask": "displayName,formattedAddress",
        },
        // Workers rejects redirect mode "error". Never follow a redirect with the API key.
        redirect: "manual",
        signal: AbortSignal.timeout(1500),
      },
    );
    if (!response.ok) return undefined;
    const result = (await response.json()) as {
      displayName?: { text?: unknown };
      formattedAddress?: unknown;
    };
    const text = (value: unknown) =>
      typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 500) : "";
    const address = text(result.formattedAddress);
    const name = text(result.displayName?.text);
    return address ? { address, ...(name ? { name } : {}) } : undefined;
  } catch {
    // A missing key, quota, timeout, or unavailable result must not stop printing.
    // The original receipt still has the map QR fallback.
    return undefined;
  }
}
