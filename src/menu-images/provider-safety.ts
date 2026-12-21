export function assertPhotoUrl(value: string, provider: "pexels" | "commons" | "openverse") {
  const url = new URL(value);
  const hosts =
    provider === "pexels" ? ["images.pexels.com"] : ["upload.wikimedia.org", "thumb.wikimedia.org"];
  if (
    url.protocol !== "https:" ||
    !hosts.includes(url.hostname) ||
    url.port ||
    url.username ||
    url.password
  )
    throw new Error("Unapproved photo host");
  if (provider === "pexels" && !url.pathname.startsWith("/photos/"))
    throw new Error("Invalid Pexels photo path");
  if (provider !== "pexels" && !url.pathname.startsWith("/wikipedia/commons/"))
    throw new Error("Invalid Commons photo path");
  if (
    url.hostname === "thumb.wikimedia.org" &&
    !url.pathname.startsWith("/wikipedia/commons/thumb/")
  )
    throw new Error("Invalid Commons thumbnail path");
  return url;
}
export async function boundedResponse(response: Response, maxBytes: number) {
  if (!response.ok || !response.body)
    throw new Error(`Image provider request failed (${response.status})`);
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body.cancel();
    throw new Error("Provider response exceeds size limit");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new Error("Provider response exceeds size limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
export function sameCommonsOriginal(left: string | undefined, right: string | undefined) {
  if (!left || !right) return false;
  const identity = (value: string) => {
    const url = assertPhotoUrl(value, "commons");
    // MediaWiki adds analytics parameters absent from Openverse's indexed URL.
    // Ignore only those known parameters, not arbitrary resource selectors.
    for (const key of ["utm_source", "utm_campaign", "utm_content"]) url.searchParams.delete(key);
    url.hash = "";
    return url.href;
  };
  try {
    return identity(left) === identity(right);
  } catch {
    return false;
  }
}
export async function downloadPhoto(
  url: string,
  provider: "pexels" | "commons" | "openverse",
  fetcher: typeof fetch = fetch,
) {
  // Redirects are rejected, never followed to a user-controlled or private destination.
  // Workers rejects redirect "error" before sending, so "manual" returns any 3xx unfollowed and
  // the status check below refuses it.
  const response = await fetcher(assertPhotoUrl(url, provider), {
    headers: { "User-Agent": "SerametMenuImages/1.0 (https://pos.seramet.co.ke)" },
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Photo download failed (${response.status})`);
  const bytes = await boundedResponse(response, 5 * 1024 * 1024);
  const contentType = response.headers.get("content-type")?.split(";")[0] ?? "";
  validatePhoto(bytes, contentType);
  return { bytes, contentType };
}
export function validatePhoto(bytes: Uint8Array, contentType: string) {
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) throw new Error("Photo must be under 5 MB");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  let width = 0,
    height = 0;
  if (
    contentType === "image/png" &&
    bytes.length >= 33 &&
    bytes[0] === 137 &&
    ascii(1, 4) === "PNG" &&
    ascii(12, 16) === "IHDR"
  ) {
    width = view.getUint32(16);
    height = view.getUint32(20);
  } else if (
    contentType === "image/webp" &&
    bytes.length >= 30 &&
    ascii(0, 4) === "RIFF" &&
    ascii(8, 12) === "WEBP"
  ) {
    const kind = ascii(12, 16);
    if (kind === "VP8X") {
      if (bytes[20]! & 2) throw new Error("Animated photos are not supported");
      width = 1 + bytes[24]! + (bytes[25]! << 8) + (bytes[26]! << 16);
      height = 1 + bytes[27]! + (bytes[28]! << 8) + (bytes[29]! << 16);
    } else if (kind === "VP8 " && bytes[23] === 157 && bytes[24] === 1 && bytes[25] === 42) {
      width = view.getUint16(26, true) & 0x3fff;
      height = view.getUint16(28, true) & 0x3fff;
    } else if (kind === "VP8L" && bytes[20] === 47) {
      const bits = view.getUint32(21, true);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    }
  } else if (contentType === "image/jpeg" && bytes[0] === 255 && bytes[1] === 216) {
    let offset = 2;
    while (offset + 9 < bytes.length && bytes[offset] === 255) {
      const marker = bytes[offset + 1]!;
      const size = view.getUint16(offset + 2);
      if (size < 2 || offset + size + 2 > bytes.length) break;
      if ([192, 193, 194].includes(marker)) {
        height = view.getUint16(offset + 5);
        width = view.getUint16(offset + 7);
        break;
      }
      offset += size + 2;
    }
  }
  if (!width || !height || width > 8192 || height > 8192 || width * height > 24_000_000)
    throw new Error("Invalid photo content or dimensions");
  return { width, height };
}
