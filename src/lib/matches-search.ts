/** True when any of the fields holds the search words. */
export function matchesSearch(search: string, fields: readonly (string | null | undefined)[]) {
  const needle = search.trim().toLowerCase();
  return !needle || fields.some((field) => field?.toLowerCase().includes(needle));
}
