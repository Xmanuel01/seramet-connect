import { humanize } from "@/finance/finance-labels";

/** "MAIN_MEALS" -> "Main meals". Names a person typed stay exactly as they wrote them. */
export function categoryName(code: string | null | undefined) {
  return code && /^[A-Z0-9]+(_[A-Z0-9]+)+$/.test(code) ? humanize(code) : (code ?? "");
}

/** The code people know an item by, or null when it is only the system's own identifier. */
export function readableItemCode(code: string | null | undefined) {
  const value = code?.trim();
  return !value || /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? null : value;
}
