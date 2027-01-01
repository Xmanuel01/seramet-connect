import type { ProviderToken } from "@/integrations/runtime/models";

/** Keeps sign-ins between server instances. Tokens are credentials: a store must encrypt them. */
export type ProviderTokenStore = {
  read(key: string): Promise<ProviderToken | undefined>;
  write(key: string, token: ProviderToken): Promise<void>;
};

/**
 * Reuses a provider sign-in until it is about to expire. Uber allows 100 sign-ins an hour and
 * each lasts 30 days, so signing in per message locks a busy restaurant out. `tokens` may be
 * shared by every request of a server instance; `store` shares them between instances.
 * Sign-ins in progress stay with one service, because Workers can't await another request's work.
 */
export class ProviderTokenService {
  private tokens: Map<string, ProviderToken>;
  private refreshes = new Map<string, Promise<ProviderToken>>();
  private refused = new Set<string>();

  constructor(
    shared: Map<string, ProviderToken> = new Map(),
    private store?: ProviderTokenStore,
  ) {
    this.tokens = shared;
  }

  async getValidToken(
    connectionId: string,
    acquire: () => Promise<ProviderToken>,
    refreshWindowMs = 60_000,
  ) {
    const usable = (token: ProviderToken | undefined): token is ProviderToken =>
      Boolean(token) &&
      !this.refused.has(token!.accessToken) &&
      new Date(token!.expiresAt).getTime() - Date.now() > refreshWindowMs;
    const current = this.tokens.get(connectionId);
    if (usable(current)) return current;
    const pending = this.refreshes.get(connectionId);
    if (pending) return pending;
    const refresh = (async () => {
      // The store only saves a sign-in: when it can't be read or written, sign in as usual.
      const stored = await this.store?.read(connectionId).catch(() => undefined);
      if (usable(stored)) {
        this.tokens.set(connectionId, stored);
        return stored;
      }
      const token = await acquire();
      if (token.connectionId !== connectionId)
        throw new Error("Provider token connection mismatch");
      this.tokens.set(connectionId, token);
      await this.store?.write(connectionId, token).catch(() => undefined);
      return token;
    })().finally(() => this.refreshes.delete(connectionId));
    this.refreshes.set(connectionId, refresh);
    return refresh;
  }

  /** Forgets a sign-in, and never takes it back from the store once the provider refused it. */
  invalidate(connectionId: string) {
    const token = this.tokens.get(connectionId);
    if (token) this.refused.add(token.accessToken);
    this.tokens.delete(connectionId);
  }

  clear() {
    this.tokens.clear();
    this.refreshes.clear();
  }
}

/** The same key for every store using one app registration, and another once its secret changes. */
export async function signInKey(parts: readonly string[]) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(parts)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
