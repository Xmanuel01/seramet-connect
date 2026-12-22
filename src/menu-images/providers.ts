import type { PhotoCandidate, PhotoProvider } from "./types";
import { assertPhotoUrl, boundedResponse } from "./provider-safety";

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): ObjectValue =>
  value && typeof value === "object" ? (value as ObjectValue) : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;
function plain(value: unknown) {
  return text(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:quot|#34);/g, '"')
    .replace(/&(?:amp|#38);/g, "&")
    .replace(/&[^;]+;/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 800);
}
function sourceLink(value: unknown, host: string) {
  try {
    const url = new URL(text(value));
    return url.protocol === "https:" &&
      url.hostname === host &&
      !url.username &&
      !url.password &&
      !url.port
      ? url.href
      : "";
  } catch {
    return "";
  }
}
export function pexelsPhotos(body: unknown): PhotoCandidate[] {
  const photos = record(body)["photos"];
  if (!Array.isArray(photos)) return [];
  return photos.flatMap((entry) => {
    const photo = record(entry),
      src = record(photo["src"]);
    try {
      const image = assertPhotoUrl(text(src["original"]), "pexels");
      const originalImageUrl = image.href;
      const thumb = new URL(image);
      image.search = "auto=compress&cs=tinysrgb&w=800&h=800&fit=clip&fm=webp";
      thumb.search = "auto=compress&cs=tinysrgb&w=300&h=300&fit=clip&fm=webp";
      const photographer = plain(photo["photographer"]),
        sourceUrl = sourceLink(photo["url"], "www.pexels.com");
      if (!sourceUrl || !photographer || !number(photo["id"])) return [];
      return [
        {
          id: `pexels:${photo["id"]}`,
          provider: "pexels" as const,
          providerId: String(photo["id"]),
          title: plain(photo["alt"]),
          imageUrl: image.href,
          originalImageUrl,
          thumbnailUrl: thumb.href,
          sourceUrl,
          photographer,
          photographerUrl: sourceLink(photo["photographer_url"], "www.pexels.com"),
          license: "Pexels License",
          licenseUrl: "https://www.pexels.com/license/",
          attribution: `Photo by ${photographer} on Pexels. Representative photograph.`,
          width: number(photo["width"]),
          height: number(photo["height"]),
          score: 0,
        },
      ];
    } catch {
      return [];
    }
  });
}
export function commonsPhotos(body: unknown): PhotoCandidate[] {
  const pages = record(record(body)["query"])["pages"];
  return Object.values(record(pages)).flatMap((entry) => {
    const page = record(entry),
      infos = page["imageinfo"];
    const info = record(Array.isArray(infos) ? infos[0] : undefined),
      metadata = record(info["extmetadata"]);
    const meta = (key: string) => record(metadata[key])["value"];
    const licenseUrl = text(meta("LicenseUrl")).replace(/^\/\//, "https://");
    const license = plain(meta("LicenseShortName"));
    // Narrow allowlist: no NC, ND, unclear multi-licences or ShareAlike obligations.
    const ccBy =
      /^https:\/\/creativecommons\.org\/licenses\/by\/(?:1\.0|2\.0|2\.5|3\.0|4\.0)\/?$/.test(
        licenseUrl,
      ) && /^CC BY [1-4]\.\d$/i.test(license);
    const cc0 =
      /^https:\/\/creativecommons\.org\/publicdomain\/zero\/1\.0\/?$/.test(licenseUrl) &&
      /^(?:CC0|CC0 1\.0)$/i.test(license);
    const pd =
      /^https:\/\/creativecommons\.org\/publicdomain\/mark\/1\.0\/?$/.test(licenseUrl) &&
      /public domain/i.test(license);
    if (
      !(ccBy || cc0 || pd) ||
      text(meta("Restrictions")) ||
      !["image/jpeg", "image/png", "image/webp"].includes(text(info["mime"]))
    )
      return [];
    const title = plain(
      text(page["title"]).replace(/^File:/, "") + " " + text(meta("ImageDescription")),
    );
    if (/\b(?:logo|diagram|illustration|drawing|painting|AI.generated)\b/i.test(title)) return [];
    try {
      const imageUrl = assertPhotoUrl(text(info["thumburl"] || info["url"]), "commons").href;
      const sourceUrl = sourceLink(info["descriptionurl"], "commons.wikimedia.org");
      const photographer = plain(meta("Artist"));
      if (
        !sourceUrl ||
        !photographer ||
        number(info["width"]) < 300 ||
        number(info["height"]) < 300
      )
        return [];
      // MediaWiki-provided thumbnail only; never derive arbitrary remote URLs.
      return [
        {
          id: `commons:${page["pageid"]}`,
          provider: "commons" as const,
          providerId: String(page["pageid"]),
          commonsPageId: String(page["pageid"]),
          title,
          imageUrl,
          originalImageUrl: assertPhotoUrl(text(info["url"]), "commons").href,
          thumbnailUrl: imageUrl,
          sourceUrl,
          photographer,
          photographerUrl:
            sourceLink(
              text(meta("Artist")).match(/href=["']([^"']+)/i)?.[1],
              "commons.wikimedia.org",
            ) ||
            sourceLink(text(meta("Artist")).match(/href=["']([^"']+)/i)?.[1], "www.flickr.com"),
          license,
          licenseUrl,
          attribution: `${photographer} / Wikimedia Commons / ${license}. Representative photograph; resized for display.`,
          width: number(info["width"]),
          height: number(info["height"]),
          score: 0,
        },
      ];
    } catch {
      return [];
    }
  });
}
export class PhotoProviderError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryAfterSeconds = 60,
  ) {
    super(message);
  }
}
// Only sources with an implemented original-source verifier may become candidates.
// Openverse is a discovery index, never the authority for reuse rights.
export function openversePhotos(body: unknown): PhotoCandidate[] {
  const results = record(body)["results"];
  if (!Array.isArray(results)) return [];
  return results.flatMap((value) => {
    const photo = record(value);
    const license = text(photo["license"]);
    const version = text(photo["license_version"]);
    const expectedLicense =
      license === "by"
        ? `https://creativecommons.org/licenses/by/${version}/`
        : license === "cc0"
          ? "https://creativecommons.org/publicdomain/zero/1.0/"
          : license === "pdm"
            ? "https://creativecommons.org/publicdomain/mark/1.0/"
            : "";
    if (
      !expectedLicense ||
      text(photo["license_url"]).replace(/\/$/, "") !== expectedLicense.replace(/\/$/, "") ||
      (license === "by" && !/^(1\.0|2\.0|2\.5|3\.0|4\.0)$/.test(version)) ||
      photo["mature"] !== false ||
      photo["source"] !== "wikimedia"
    )
      return [];
    try {
      const sourceUrl = sourceLink(photo["foreign_landing_url"], "commons.wikimedia.org");
      if (!sourceUrl) return [];
      const source = new URL(sourceUrl);
      const pageId = source.searchParams.get("curid");
      if (source.pathname !== "/w/index.php" || !pageId || !/^\d+$/.test(pageId)) return [];
      const original = assertPhotoUrl(text(photo["url"]), "commons").href;
      const creator = plain(photo["creator"]),
        title = plain(photo["title"]);
      if (
        !creator ||
        /\b(logo|diagram|illustration|drawing|painting|AI.generated)\b/i.test(title) ||
        number(photo["width"]) < 300 ||
        number(photo["height"]) < 300
      )
        return [];
      const id = text(photo["id"]);
      if (!/^[\da-f-]{36}$/.test(id)) return [];
      return [
        {
          id: `openverse:${id}`,
          provider: "openverse" as const,
          providerId: id,
          commonsPageId: pageId,
          title,
          imageUrl: original,
          originalImageUrl: original,
          thumbnailUrl: `https://api.openverse.org/v1/images/${id}/thumb/`,
          sourceUrl,
          photographer: creator,
          photographerUrl:
            sourceLink(photo["creator_url"], "commons.wikimedia.org") ||
            sourceLink(photo["creator_url"], "www.flickr.com"),
          license:
            license === "by" ? `CC BY ${version}` : license === "cc0" ? "CC0" : "Public domain",
          licenseUrl: expectedLicense,
          attribution: `${title} by ${creator}, ${expectedLicense}. Discovered through Openverse. Representative photograph.`,
          discoveredVia: `https://openverse.org/image/${id}`,
          width: number(photo["width"]),
          height: number(photo["height"]),
          score: 0,
        },
      ];
    } catch {
      return [];
    }
  });
}
// Retry-After can be either a delay or an HTTP date. Never shorten a provider's
// long cooldown to the old one-hour ceiling, even if this job will expire first.
function providerDelay(response: Response, status: number) {
  const raw = response.headers.get("retry-after")?.trim();
  const fallback = status === 429 ? 300 : 60;
  if (!raw) return fallback;
  const seconds = /^\d+$/.test(raw)
    ? Number(raw)
    : Math.ceil((Date.parse(raw) - Date.now()) / 1000);
  if (!Number.isFinite(seconds)) return fallback;
  // Keep persisted timestamps in four-digit ISO year range even for bad input.
  const maxSeconds = Math.floor((Date.UTC(9999, 0, 1) - Date.now()) / 1000);
  return Math.min(maxSeconds, Math.max(60, seconds));
}

function providerLimit(provider: PhotoProvider, response: Response) {
  const name = { openverse: "Openverse", commons: "Wikimedia Commons", pexels: "Pexels" }[provider];
  return new PhotoProviderError(
    `${name} is limiting photo searches`,
    429,
    providerDelay(response, 429),
  );
}

export async function searchPhotoProvider(
  provider: PhotoProvider,
  query: string,
  options: {
    apiKey?: string;
    accessToken?: string;
    fetcher?: typeof fetch;
    contact?: string;
    commonsPageId?: string;
    thumbnailSize?: number;
  } = {},
) {
  const fetcher = options.fetcher ?? fetch;
  let url: URL;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (provider === "openverse") {
    url = new URL("https://api.openverse.org/v1/images/");
    url.search = new URLSearchParams({
      q: query,
      license_type: "commercial,modification",
      license: "cc0,pdm,by",
      source: "wikimedia",
      page_size: "20",
      mature: "false",
    }).toString();
    if (options.accessToken) headers["Authorization"] = `Bearer ${options.accessToken}`;
  } else if (provider === "pexels") {
    if (!options.apiKey) throw new PhotoProviderError("Pexels is not configured", 503);
    url = new URL("https://api.pexels.com/v1/search");
    url.search = new URLSearchParams({ query, per_page: "15", size: "medium" }).toString();
    headers["Authorization"] = options.apiKey;
  } else {
    url = new URL("https://commons.wikimedia.org/w/api.php");
    url.search = new URLSearchParams({
      action: "query",
      format: "json",
      generator: "search",
      gsrsearch: query + " filetype:bitmap",
      gsrnamespace: "6",
      gsrlimit: "20",
      prop: "imageinfo",
      iiprop: "url|size|mime|extmetadata",
      iiurlwidth: "800",
      iiurlheight: "800",
      maxlag: "5",
    }).toString();
    if (options.commonsPageId) {
      if (!/^\d+$/.test(options.commonsPageId)) throw new Error("Invalid Commons image identifier");
      for (const parameter of ["generator", "gsrsearch", "gsrnamespace", "gsrlimit"])
        url.searchParams.delete(parameter);
      url.searchParams.set("pageids", options.commonsPageId);
      const size = options.thumbnailSize === 300 ? "300" : "800";
      url.searchParams.set("iiurlwidth", size);
      url.searchParams.set("iiurlheight", size);
    }
    headers["User-Agent"] =
      `SerametMenuImages/1.0 (${options.contact ?? "https://pos.seramet.co.ke"})`;
  }
  const response = await fetcher(url, {
    headers,
    // Workers rejects redirect "error" before sending; "manual" returns any 3xx, which is not
    // ok and is refused below, so redirects are still never followed.
    redirect: "manual",
    signal: AbortSignal.timeout(12_000),
  });
  if (response.status === 429) throw providerLimit(provider, response);
  if (!response.ok)
    throw new PhotoProviderError(
      `Photo provider unavailable (${response.status})`,
      response.status,
      providerDelay(response, response.status),
    );
  const body: unknown = JSON.parse(
    new TextDecoder().decode(await boundedResponse(response, 2 * 1024 * 1024)),
  );
  const error = record(body)["error"];
  if (provider === "commons" && record(error)["code"] === "ratelimited")
    throw providerLimit(provider, response);
  if (error)
    throw new PhotoProviderError("Photo provider is busy", 503, providerDelay(response, 503));
  return {
    photos:
      provider === "openverse"
        ? openversePhotos(body)
        : provider === "pexels"
          ? pexelsPhotos(body)
          : commonsPhotos(body),
    remaining:
      response.headers.get("x-ratelimit-available-anon_sustained") ??
      response.headers.get("x-ratelimit-remaining"),
    reset: response.headers.get("x-ratelimit-reset"),
  };
}
