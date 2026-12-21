/**
 * The runtime's only route to the cloud: the Phase 2 synchronisation API and the Phase 3
 * snapshot endpoints, authenticated with the installation credential. Every failure is
 * classified, so callers never treat a refused request as "no internet" or the other way round
 * (docs/hybrid/phase-3/SYNC_CLIENT.md#failure-classification).
 */
export type CloudFailureKind =
  /** DNS, TCP, TLS or timeout: the cloud could not be reached. */
  | "NETWORK"
  /** Reached, but the service answered 5xx or 429. */
  | "UNAVAILABLE"
  /** Credential missing, expired, revoked, or the rollout no longer allows sync. */
  | "AUTHENTICATION"
  /** 409 cursor ahead, 410 resync required. */
  | "CURSOR"
  /** Any other 4xx: a bug or contract mismatch; not retried blindly. */
  | "REJECTED"
  /** The body was not the expected JSON. */
  | "PROTOCOL";

export class CloudRequestError extends Error {
  constructor(
    readonly kind: CloudFailureKind,
    readonly status: number | null,
    readonly code: string,
    readonly body?: Record<string, unknown>,
  ) {
    super(`${kind}${status ? ` ${status}` : ""}: ${code}`);
  }
}

export type CloudClientOptions = {
  baseUrl: string;
  credential: () => string | null;
  timeoutMs: number;
  fetch?: typeof fetch;
};

export type CloudResponse = Record<string, unknown> & { ok: true };

export class CloudClient {
  private readonly prefix: string;
  private readonly fetcher: typeof fetch;
  /** Request statistics for diagnostics and resource measurement. */
  readonly stats = { requests: 0, failures: 0, bytesReceived: 0, bytesSent: 0 };

  constructor(private readonly options: CloudClientOptions) {
    this.prefix = `${options.baseUrl.replace(/\/$/, "")}/api/seramet/hybrid/sync/v1/`;
    this.fetcher = options.fetch ?? fetch;
  }

  async request(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    query?: Record<string, string | number | null | undefined>,
  ): Promise<CloudResponse> {
    const credential = this.options.credential();
    if (!credential) throw new CloudRequestError("AUTHENTICATION", null, "CREDENTIAL_MISSING");
    const url = new URL(this.prefix + path);
    for (const [key, value] of Object.entries(query ?? {}))
      if (value !== null && value !== undefined) url.searchParams.set(key, String(value));
    const payload = body === undefined ? undefined : JSON.stringify(body);
    this.stats.requests += 1;
    this.stats.bytesSent += payload?.length ?? 0;
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs),
        headers: {
          authorization: `Bearer ${credential}`,
          accept: "application/json",
          ...(payload ? { "content-type": "application/json" } : {}),
        },
        ...(payload ? { body: payload } : {}),
      });
    } catch (error) {
      this.stats.failures += 1;
      const name = (error as Error).name;
      throw new CloudRequestError(
        "NETWORK",
        null,
        name === "TimeoutError" ? "TIMEOUT" : "UNREACHABLE",
      );
    }
    const text = await response.text();
    this.stats.bytesReceived += text.length;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      this.stats.failures += 1;
      throw new CloudRequestError(
        response.status >= 500 ? "UNAVAILABLE" : "PROTOCOL",
        response.status,
        "INVALID_JSON",
      );
    }
    if (response.ok && parsed["ok"] === true) return parsed as CloudResponse;
    this.stats.failures += 1;
    const code = typeof parsed["code"] === "string" ? parsed["code"] : `HTTP_${response.status}`;
    const status = response.status;
    const kind: CloudFailureKind =
      status === 401 || status === 403
        ? "AUTHENTICATION"
        : status === 409 || status === 410
          ? "CURSOR"
          : status === 429 || status >= 500
            ? "UNAVAILABLE"
            : "REJECTED";
    throw new CloudRequestError(kind, status, code, parsed);
  }
}

/** Management registration happens in the cloud UI; this is used by tests and support tools. */
export async function registerInstallation(input: {
  baseUrl: string;
  /** A signed-in manager's bearer token (full authentication with device.activate). */
  managerToken: string;
  hardwareDeviceId: string;
  registrationKey: string;
  appVersion: string;
  fetch?: typeof fetch;
}) {
  const fetcher = input.fetch ?? fetch;
  const response = await fetcher(
    `${input.baseUrl.replace(/\/$/, "")}/api/seramet/hybrid/sync/v1/devices`,
    {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${input.managerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        hardwareDeviceId: input.hardwareDeviceId,
        registrationKey: input.registrationKey,
        protocolVersion: 1,
        appVersion: input.appVersion,
      }),
    },
  );
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok || body["ok"] !== true)
    throw new CloudRequestError("REJECTED", response.status, String(body["code"] ?? "FAILED"));
  return body as {
    deviceId: string;
    branchId: string;
    credential: string;
    credentialExpiresAt: string;
    initialCheckpoint: number;
  };
}
