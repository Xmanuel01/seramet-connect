import type { IntegrationEnvironment } from "@/integrations/types";
import {
  AuthenticationError,
  AuthorizationError,
  IntegrationError,
  ProviderUnavailableError,
  RateLimitError,
  TimeoutError,
} from "@/integrations/runtime/integration-errors";
import { redactSensitive, type IntegrationLogger } from "@/integrations/runtime/redaction";

export type ProviderHttpRequest = {
  tenantId: string;
  branchId?: string;
  connectionId: string;
  providerId: string;
  environment: IntegrationEnvironment;
  operation: string;
  correlationId: string;
  baseUrls: Record<IntegrationEnvironment, string | undefined>;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  allowSharedEnvironmentUrl?: boolean;
};

export type ProviderHttpResponse<T> = {
  status: number;
  data: T;
  headers: Record<string, string>;
  durationMs: number;
};

export class ProviderHttpClient {
  constructor(
    private logger: IntegrationLogger,
    // Called through a wrapper: Workers throws "Illegal invocation" when the global fetch is
    // called as a method of another object (`this.fetcher(...)`).
    private fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async request<T>(input: ProviderHttpRequest): Promise<ProviderHttpResponse<T>> {
    const baseUrl = input.baseUrls[input.environment];
    if (!baseUrl)
      throw new IntegrationError(
        `${input.environment} base URL is not configured`,
        "ENVIRONMENT_URL_MISSING",
        false,
        409,
      );
    if (!input.allowSharedEnvironmentUrl)
      assertEnvironmentIsolation(input.environment, baseUrl, input.baseUrls);
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? 10_000);
    try {
      const response = await this.fetcher(
        new URL(input.path.replace(/^\//, ""), `${baseUrl.replace(/\/$/, "")}/`),
        {
          method: input.method ?? "GET",
          headers: {
            Accept: "application/json",
            "x-correlation-id": input.correlationId,
            ...input.headers,
          },
          ...(input.body === undefined
            ? {}
            : { body: typeof input.body === "string" ? input.body : JSON.stringify(input.body) }),
          signal: controller.signal,
        },
      );
      const text = await response.text();
      const data = parseResponse(text) as T;
      const headers = Object.fromEntries(response.headers.entries());
      if (!response.ok) throw errorForResponse(response.status, headers, data);
      this.logger.write({
        ...logFields(input),
        status: "SUCCESS",
        durationMs: Date.now() - startedAt,
        metadata: { responseStatus: response.status },
      });
      return { status: response.status, data, headers, durationMs: Date.now() - startedAt };
    } catch (error) {
      const normalized =
        error instanceof DOMException && error.name === "AbortError" ? new TimeoutError() : error;
      this.logger.write({
        ...logFields(input),
        status: "FAILED",
        durationMs: Date.now() - startedAt,
        metadata: redactSensitive({
          error: normalized instanceof Error ? normalized.message : "Provider request failed",
        }),
      });
      if (normalized instanceof IntegrationError) throw normalized;
      throw new ProviderUnavailableError(
        normalized instanceof Error ? normalized.message : undefined,
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}

function assertEnvironmentIsolation(
  environment: IntegrationEnvironment,
  baseUrl: string,
  baseUrls: ProviderHttpRequest["baseUrls"],
) {
  if (
    environment === "SANDBOX" &&
    baseUrls.PRODUCTION &&
    normalizeUrl(baseUrl) === normalizeUrl(baseUrls.PRODUCTION)
  ) {
    throw new IntegrationError(
      "Sandbox connection cannot use the production base URL",
      "ENVIRONMENT_ISOLATION",
      false,
      409,
    );
  }
}
const normalizeUrl = (value: string) => value.replace(/\/$/, "").toLowerCase();
const parseResponse = (text: string) => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
};
function errorForResponse(status: number, headers: Record<string, string>, data: unknown) {
  if (status === 401) return new AuthenticationError();
  if (status === 403) return new AuthorizationError();
  if (status === 429)
    return new RateLimitError(
      "Provider rate limit reached",
      parseRetryAfter(headers["retry-after"]),
    );
  if (status >= 500) return new ProviderUnavailableError(`Provider returned HTTP ${status}`);
  const reason = providerReason(data);
  return new IntegrationError(
    `Provider returned HTTP ${status}${reason ? `: ${reason}` : ""}`,
    `HTTP_${status}`,
    false,
    status,
  );
}

const REASON_FIELDS = ["code", "error_code", "errorCode", "error", "title"] as const;
const DETAIL_FIELDS = ["message", "error_description", "errorMessage", "detail", "description"];
const MAX_REASON_LENGTH = 200;

/**
 * The provider's own short reason for refusing a request (for example Uber's `code` and
 * `message`), so staff and support can see why it was refused instead of a bare status.
 * Only short text fields are read; anything that looks like an email address or a phone or
 * card number is masked, and the result is cut to a short line.
 */
export function providerReason(data: unknown): string | undefined {
  const record =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : undefined;
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  let parts: string[];
  if (record) {
    const nested =
      record["error"] && typeof record["error"] === "object"
        ? (record["error"] as Record<string, unknown>)
        : undefined;
    const source = nested ?? record;
    const code = REASON_FIELDS.map((field) => text(source[field])).find(Boolean);
    const detail = DETAIL_FIELDS.map((field) => text(source[field])).find(Boolean);
    parts = [code, detail].filter((part): part is string => Boolean(part));
    if (parts.length === 2 && parts[1]!.toLowerCase().includes(parts[0]!.toLowerCase()))
      parts = [parts[1]!];
  } else {
    const raw = text(data);
    // A page of HTML or other long text says nothing useful in a log line.
    parts = raw && raw.length <= MAX_REASON_LENGTH && !raw.startsWith("<") ? [raw] : [];
  }
  if (!parts.length) return undefined;
  const reason = parts
    .join(": ")
    .replace(/\s+/g, " ")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/\+?\d[\d\s-]{6,}\d/g, "[number]");
  return reason.length > MAX_REASON_LENGTH
    ? `${reason.slice(0, MAX_REASON_LENGTH - 1).trimEnd()}…`
    : reason;
}
function parseRetryAfter(value?: string) {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}
function logFields(input: ProviderHttpRequest) {
  return {
    tenantId: input.tenantId,
    ...(input.branchId ? { branchId: input.branchId } : {}),
    connectionId: input.connectionId,
    providerId: input.providerId,
    operation: input.operation,
    correlationId: input.correlationId,
  };
}
