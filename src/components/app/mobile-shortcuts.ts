import { useCallback, useEffect, useState } from "react";
import { navItemMatchesPath, type NavGroup, type NavItem } from "./nav";

/**
 * Phone side panel shortcuts: pages a person pinned and pages they opened recently.
 * Stored on this device only, per tenant and user, as page keys. Keys are resolved against
 * the navigation the person may see right now, so a page they lost access to disappears
 * instead of becoming a dead link.
 */
export const MAX_PINNED = 8;
export const MAX_RECENT = 6;

export function navItemKey(item: NavItem): string {
  if (!item.to) return "";
  const search = item.search ? new URLSearchParams(Object.entries(item.search)).toString() : "";
  return search ? `${item.to}?${search}` : item.to;
}

export function toggleKey(keys: readonly string[], key: string, max = MAX_PINNED): string[] {
  if (!key) return [...keys];
  if (keys.includes(key)) return keys.filter((existing) => existing !== key);
  return [...keys, key].slice(-max);
}

export function pushRecentKey(keys: readonly string[], key: string, max = MAX_RECENT): string[] {
  if (!key) return [...keys];
  return [key, ...keys.filter((existing) => existing !== key)].slice(0, max);
}

/** The visible entry for each key, in key order; keys without a visible entry are dropped. */
export function resolveShortcutKeys(keys: readonly string[], groups: readonly NavGroup[]) {
  const byKey = new Map<string, NavItem>();
  for (const group of groups)
    for (const item of group.items) {
      const key = navItemKey(item);
      if (key && !byKey.has(key)) byKey.set(key, item);
    }
  return keys.flatMap((key) => {
    const item = byKey.get(key);
    return item ? [item] : [];
  });
}

/** The plain (query-free) visible entry for a path, used to record a recent visit. */
export function navItemForPath(path: string, groups: readonly NavGroup[]): NavItem | undefined {
  for (const group of groups)
    for (const item of group.items) if (!item.search && navItemMatchesPath(item, path)) return item;
  return undefined;
}

export function shortcutStorageKey(kind: "pinned" | "recent", tenantId: string, userId: string) {
  return `seramet.mobile.${kind}.${tenantId || "none"}.${userId || "none"}`;
}

export function parseStoredKeys(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === "string").slice(0, 50)
      : [];
  } catch {
    return [];
  }
}

/** A list of page keys kept in localStorage; the page keeps working when storage is blocked. */
export function useStoredKeys(storageKey: string) {
  const [keys, setKeys] = useState<string[]>([]);
  useEffect(() => {
    const read = () => {
      try {
        setKeys(parseStoredKeys(window.localStorage.getItem(storageKey)));
      } catch {
        setKeys([]);
      }
    };
    read();
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey) read();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [storageKey]);
  const update = useCallback(
    (next: (current: string[]) => string[]) => {
      setKeys((current) => {
        const value = next(current);
        try {
          window.localStorage.setItem(storageKey, JSON.stringify(value));
        } catch {
          // Shortcuts stay for this visit only.
        }
        return value;
      });
    },
    [storageKey],
  );
  return [keys, update] as const;
}
