/**
 * Reads a request body as text, stopping as soon as it passes maxBytes. A declared
 * content-length over the limit is refused before reading, and a chunked body without one is
 * cut off at the limit instead of being buffered whole. Returns null when the body is too
 * large, so each caller answers with its own error.
 */
export async function readBoundedText(request: Request, maxBytes: number) {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "",
    size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
