import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { createHubClient, type HubClient } from "@/lib/hybrid-hub-client";

const browserStorage = (kind: "localStorage" | "sessionStorage") => {
  try {
    return typeof window === "undefined" ? null : window[kind];
  } catch {
    return null;
  }
};

let browserClient: HubClient | null = null;

/** The one hub connection for this tab (shared by every screen and the app start-up). */
export function hubClient(): HubClient {
  browserClient ??= createHubClient({
    fetch: (input, init) => fetch(input, init),
    cloudFetch: (path, init) => authenticatedFetch(path, init),
    storage: browserStorage("localStorage"),
    sessionStorage: browserStorage("sessionStorage"),
    online: () => (typeof navigator === "undefined" ? true : navigator.onLine),
    now: Date.now,
  });
  return browserClient;
}

/** Test hook: replace the tab's client. */
export function setHubClientForTests(client: HubClient | null) {
  browserClient = client;
}
