/**
 * Modifier groups a restaurant configured on a catalogue item. They are stored in
 * `menu_catalog_items.payload_json.modifierGroups`, the same source the digital guest menu
 * reads, so every channel offers the same choices with the same prices and limits.
 */
export type MenuModifierOption = {
  id: string;
  name: string;
  priceMinor: number;
  available: boolean;
};

export type MenuModifierGroup = {
  id: string;
  name: string;
  required: boolean;
  minimum: number;
  maximum: number;
  options: MenuModifierOption[];
};

type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function safeInteger(value: unknown) {
  const parsed = Number(value ?? 0);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/** Reads the modifier groups of one catalogue item payload. Groups or options without an id are left out. */
export function parseMenuModifierGroups(payload: unknown): MenuModifierGroup[] {
  const rawGroups =
    isRow(payload) && Array.isArray(payload["modifierGroups"]) ? payload["modifierGroups"] : [];
  return rawGroups
    .filter(isRow)
    .map((group) => {
      const options = (Array.isArray(group["options"]) ? group["options"] : [])
        .filter(isRow)
        .map((option) => ({
          id: String(option["id"] ?? ""),
          name: String(option["name"] ?? "Option"),
          priceMinor: safeInteger(option["priceMinor"]),
          available: option["available"] !== false,
        }))
        .filter((option) => option.id);
      const minimum = safeInteger(group["minimum"]);
      const maximum = Math.max(minimum, safeInteger(group["maximum"] ?? options.length));
      return {
        id: String(group["id"] ?? ""),
        name: String(group["name"] ?? "Options"),
        required: minimum > 0,
        minimum,
        maximum,
        options,
      };
    })
    .filter((group) => group.id);
}
