import { decodeJwt } from "jose";
import { z } from "zod";
import type { SerametEnv } from "@/lib/seramet-auth";
import { DatabaseRateLimiter } from "@/server/rate-limit";
import { ServerOperationError, publicError } from "@/server/errors";
import { verifyExternalIdentity } from "@/server/identity/supabase-identity";
import { resolveRuntimeConfiguration } from "@/server/environment";
import { structuredServerLog } from "@/server/logging";
import { clearPosSessionCookie, PosIdentityService } from "@/server/pos-auth-service";
import { acceptEmployeeInvitation } from "@/server/employee-invitations";

const credentialsSchema = z
  .object({ email: z.string().trim().email().max(254), password: z.string().min(10).max(200) })
  .strict();
const signupSchema = credentialsSchema.extend({ name: z.string().trim().min(2).max(100) }).strict();

const newPasswordSchema = z.string().min(10).max(200);
const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1).max(200), newPassword: newPasswordSchema })
  .strict();
const forgotPasswordSchema = z.object({ email: z.string().trim().email().max(254) }).strict();
const resetPasswordSchema = z
  .object({ token: z.string().min(1).max(8192), newPassword: newPasswordSchema })
  .strict();

type SupabaseSessionPayload = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  user?: { id?: string; email?: string; email_confirmed_at?: string | null };
};

export async function handleSupabaseAuthApi(
  request: Request,
  env: SerametEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/seramet/public/auth")) return null;
  const correlationId = request.headers.get("x-correlation-id") ?? crypto.randomUUID();
  const availability = publicAuthAvailability(env);
  const database = env.SERAMET_DB;
  const databaseAvailable = Boolean(database);
  if (url.pathname === "/api/seramet/public/auth/config" && request.method === "GET") {
    return Response.json({
      ok: true,
      provider: env.SERAMET_IDENTITY_PROVIDER ?? "unconfigured",
      enabled:
        env.SERAMET_IDENTITY_PROVIDER === "supabase" &&
        Boolean(env.SERAMET_SUPABASE_URL?.trim()) &&
        Boolean(env.SERAMET_SUPABASE_PUBLISHABLE_KEY?.trim()),
    });
  }
  assertSameOrigin(request, env);
  if (url.pathname === "/api/seramet/public/auth/accept-invitation" && request.method === "POST") {
    if (!database)
      throw new ServerOperationError("DATABASE_UNAVAILABLE", 503, "Identity database unavailable");
    await throttle(env, request, "staff-activation", 10, 900);
    return acceptEmployeeInvitation(request, env);
  }

  if (url.pathname === "/api/seramet/public/auth/signup" && request.method === "POST") {
    const body = parse(signupSchema, await request.json().catch(() => null));
    if (databaseAvailable) {
      await throttle(env, request, `signup:${body.email.toLowerCase()}`, 5, 60 * 60);
    }
    const redirect = `${trustedOrigin(request, env)}/login?account=1&verified=1`;
    const response = await supabaseRequest<SupabaseSessionPayload>(
      env,
      `/auth/v1/signup?redirect_to=${encodeURIComponent(redirect)}`,
      { email: body.email, password: body.password, data: { display_name: body.name } },
    );
    const headers = sessionCookies(response, env);
    return Response.json(
      {
        ok: true,
        verificationRequired: !response.access_token,
        authenticated: Boolean(response.access_token),
      },
      { status: 202, headers },
    );
  }

  if (url.pathname === "/api/seramet/public/auth/login" && request.method === "POST") {
    let stage: PublicAuthLoginStage = "request-validation";
    structuredServerLog({
      environment: resolveRuntimeConfiguration(env).environment,
      operation: "public-auth-login",
      result: "started",
      correlationId,
      metadata: {
        route: url.pathname,
        stage,
        databaseAvailability: availability.databaseAvailability,
        requiredConfigAvailability: availability.requiredConfigAvailability,
      },
    });
    try {
      const body = parse(credentialsSchema, await request.json().catch(() => null));
      stage = "rate-limit";
      if (databaseAvailable) {
        await throttle(env, request, `login:${body.email.toLowerCase()}`, 10, 15 * 60);
      }
      stage = "supabase-auth";
      const response = await supabaseRequest<SupabaseSessionPayload>(
        env,
        "/auth/v1/token?grant_type=password",
        body,
        undefined,
        "Email or password is incorrect",
      );
      stage = "session-cookie";
      if (!response.access_token || !response.refresh_token) {
        throw new ServerOperationError(
          "AUTHENTICATION_REQUIRED",
          401,
          "Email or password is incorrect",
        );
      }
      structuredServerLog({
        environment: resolveRuntimeConfiguration(env).environment,
        operation: "public-auth-login",
        result: "succeeded",
        correlationId,
        metadata: {
          route: url.pathname,
          stage,
          databaseAvailability: availability.databaseAvailability,
          requiredConfigAvailability: availability.requiredConfigAvailability,
        },
      });
      const headers = sessionCookies(response, env);
      const previousPosSession = readCookie(request, "seramet_pos_session");
      if (previousPosSession && database) {
        await new PosIdentityService(database).logoutPosSession(previousPosSession);
      }
      headers.append(
        "set-cookie",
        clearPosSessionCookie(resolveRuntimeConfiguration(env).productionLike),
      );
      return Response.json({ ok: true, authenticated: true }, { headers });
    } catch (error) {
      logPublicAuthFailure({
        env,
        route: url.pathname,
        stage,
        correlationId,
        availability,
        error,
      });
      if (error instanceof ServerOperationError) {
        return Response.json(publicError(error, correlationId).body, { status: error.status });
      }
      return Response.json(publicError(error, correlationId).body, { status: 500 });
    }
  }

  if (url.pathname === "/api/seramet/public/auth/refresh" && request.method === "POST") {
    const refreshToken = readCookie(request, "seramet_refresh");
    if (!refreshToken)
      throw new ServerOperationError("AUTHENTICATION_REQUIRED", 401, "Session expired");
    if (databaseAvailable) {
      await throttle(env, request, "refresh", 30, 60);
    }
    const response = await supabaseRequest<SupabaseSessionPayload>(
      env,
      "/auth/v1/token?grant_type=refresh_token",
      { refresh_token: refreshToken },
      undefined,
      "Session expired",
    );
    if (!response.access_token || !response.refresh_token) {
      throw new ServerOperationError("AUTHENTICATION_REQUIRED", 401, "Session expired");
    }
    return Response.json(
      { ok: true, authenticated: true },
      { headers: sessionCookies(response, env) },
    );
  }

  if (url.pathname === "/api/seramet/public/auth/change-password" && request.method === "POST") {
    const body = parse(changePasswordSchema, await request.json().catch(() => null));
    const accessToken = readCookie(request, "seramet_access");
    const identity = accessToken
      ? await verifyExternalIdentity(accessToken, env).catch(() => undefined)
      : undefined;
    if (!identity?.email)
      throw new ServerOperationError("AUTHENTICATION_REQUIRED", 401, "Sign in again to continue");
    if (body.newPassword === body.currentPassword)
      throw new ServerOperationError("VALIDATION_FAILED", 400, samePassword);
    if (database) await throttleAccount(env, "password-change", identity.subject, 5, 15 * 60);
    // Signing in with the current password proves who is asking, not just who left a till open.
    // A wrong one answers 400: 401 is kept for a browser whose own session has ended.
    const session = await supabaseRequest<SupabaseSessionPayload>(
      env,
      "/auth/v1/token?grant_type=password",
      { email: identity.email, password: body.currentPassword },
    ).catch((error: unknown) => {
      if (error instanceof ServerOperationError && error.status === 401) return undefined;
      throw error;
    });
    if (!session?.access_token || !session.refresh_token || session.user?.id !== identity.subject)
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        "Your current password is incorrect",
      );
    try {
      await setPassword(env, session.access_token, body.newPassword);
    } catch (error) {
      // The person keeps the session they had; the one opened for the check is not left behind.
      await supabaseRequest(env, "/auth/v1/logout?scope=local", undefined, session.access_token)
        // The password was not changed, which is what the person needs to hear.
        .catch(() => undefined);
      throw error;
    }
    const current = await verifyExternalIdentity(session.access_token, env).catch(() => undefined);
    const signedOutElsewhere = await endAccountSessions(
      env,
      session.access_token,
      identity.subject,
      current?.sessionId,
    );
    return Response.json(
      { ok: true, signedOutElsewhere },
      { headers: sessionCookies(session, env) },
    );
  }

  if (url.pathname === "/api/seramet/public/auth/forgot-password" && request.method === "POST") {
    const body = parse(forgotPasswordSchema, await request.json().catch(() => null));
    if (database) await throttle(env, request, "password-reset-request", 5, 60 * 60);
    const redirect = `${trustedOrigin(request, env)}/reset-password`;
    try {
      await supabaseRequest(env, `/auth/v1/recover?redirect_to=${encodeURIComponent(redirect)}`, {
        email: body.email,
      });
    } catch (error) {
      // Never say whether an address has an account; only an outage is reported.
      if (error instanceof ServerOperationError && error.status >= 500) throw error;
    }
    return Response.json({ ok: true }, { status: 202, headers: { "cache-control": "no-store" } });
  }

  if (url.pathname === "/api/seramet/public/auth/reset-password" && request.method === "POST") {
    const body = parse(resetPasswordSchema, await request.json().catch(() => null));
    if (database) await throttle(env, request, "password-reset", 10, 15 * 60);
    const identity = await verifyExternalIdentity(body.token, env).catch(() => undefined);
    if (!identity || !openedByEmailLink(body.token))
      throw new ServerOperationError(
        "AUTHENTICATION_REQUIRED",
        401,
        "This link has expired or was already used. Ask for a new one.",
      );
    await setPassword(env, body.token, body.newPassword);
    await endAccountSessions(env, body.token, identity.subject);
    return Response.json({ ok: true }, { headers: clearSessionCookies(env) });
  }

  if (url.pathname === "/api/seramet/public/auth/logout" && request.method === "POST") {
    const accessToken = readCookie(request, "seramet_access");
    if (accessToken) {
      const identity = await verifyExternalIdentity(accessToken, env).catch(() => undefined);
      if (identity && database) {
        await database
          .prepare(
            `UPDATE auth_sessions SET revoked_at=?
           WHERE id=? AND revoked_at IS NULL AND tenant_id IN (
             SELECT tenant_id FROM identity_accounts WHERE provider=? AND subject=?
           )`,
          )
          .bind(new Date().toISOString(), identity.sessionId, identity.provider, identity.subject)
          .run();
      }
      await supabaseRequest(env, "/auth/v1/logout", undefined, accessToken, "Logout failed").catch(
        () => undefined,
      );
    }
    return Response.json({ ok: true }, { headers: clearSessionCookies(env) });
  }

  if (url.pathname === "/api/seramet/public/auth/status" && request.method === "GET") {
    const token =
      request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ??
      readCookie(request, "seramet_access");
    if (!token) return Response.json({ ok: true, authenticated: false, restaurants: [] });
    let identity;
    try {
      identity = await verifyExternalIdentity(token, env);
    } catch {
      return Response.json(
        { ok: true, authenticated: false, restaurants: [] },
        { headers: clearSessionCookies(env) },
      );
    }
    if (!database) {
      return Response.json({
        ok: true,
        authenticated: true,
        identity: {
          email: identity.email ?? null,
          phone: identity.phone ?? null,
          displayName: identity.displayName ?? null,
        },
        restaurants: [],
      });
    }

    const result = await database
      .prepare(
        `SELECT i.tenant_id,t.slug,t.trading_name,p.status AS onboarding_status
       FROM identity_accounts i JOIN tenants t ON t.id=i.tenant_id AND t.active=1
       LEFT JOIN onboarding_wizard_progress p ON p.tenant_id=t.id
       WHERE i.provider=? AND i.subject=? ORDER BY t.trading_name,t.id LIMIT 50`,
      )
      .bind(identity.provider, identity.subject)
      .all<{
        tenant_id: string;
        slug: string;
        trading_name: string;
        onboarding_status: string | null;
      }>();
    return Response.json({
      ok: true,
      authenticated: true,
      identity: {
        email: identity.email ?? null,
        phone: identity.phone ?? null,
        displayName: identity.displayName ?? null,
      },
      restaurants: (result.results ?? []).map((row) => ({
        tenantId: row.tenant_id,
        slug: row.slug,
        name: row.trading_name,
        ...(row.onboarding_status === "IN_PROGRESS" || row.onboarding_status === "COMPLETED"
          ? { onboardingStatus: row.onboarding_status }
          : {}),
      })),
    });
  }

  return new Response(null, { status: 404 });
}

const samePassword = "Choose a password you are not already using";

async function setPassword(env: SerametEnv, accessToken: string, password: string) {
  const refusals: Record<string, string> = {
    same_password: samePassword,
    weak_password: "That password is too easy to guess. Choose a longer or less common one.",
  };
  await supabaseRequest(env, "/auth/v1/user", { password }, accessToken, "Password not changed", {
    method: "PUT",
    refusals,
  });
}

/**
 * Ends the account's other sessions, here and at the identity provider, after its password
 * changed. The password is already changed, so a failure is reported rather than thrown.
 */
async function endAccountSessions(
  env: SerametEnv,
  accessToken: string,
  subject: string,
  keepSessionId?: string,
) {
  const scope = keepSessionId ? "others" : "global";
  const ended = await Promise.allSettled([
    supabaseRequest(env, `/auth/v1/logout?scope=${scope}`, undefined, accessToken),
    env.SERAMET_DB?.prepare(
      `UPDATE auth_sessions SET revoked_at=?
       WHERE revoked_at IS NULL AND id LIKE 'supabase:%' AND id<>?
         AND EXISTS (SELECT 1 FROM identity_accounts i
                     WHERE i.tenant_id=auth_sessions.tenant_id AND i.user_id=auth_sessions.user_id
                       AND i.provider='supabase' AND i.subject=?)`,
    )
      .bind(new Date().toISOString(), keepSessionId ?? "", subject)
      .run(),
  ]);
  return ended.every((result) => result.status === "fulfilled");
}

/**
 * True for a verified token that came from an emailed link within the last hour. A token from an
 * ordinary password sign-in must go through change-password, which asks for the current password.
 */
function openedByEmailLink(token: string) {
  const methods = decodeJwt(token)["amr"];
  if (!Array.isArray(methods)) return false;
  const cutoff = Date.now() / 1000 - 60 * 60;
  return methods.some(
    (entry: { method?: unknown; timestamp?: unknown }) =>
      (entry?.method === "otp" || entry?.method === "recovery") &&
      typeof entry.timestamp === "number" &&
      entry.timestamp >= cutoff,
  );
}

async function supabaseRequest<T = Record<string, unknown>>(
  env: SerametEnv,
  path: string,
  body?: unknown,
  bearer?: string,
  publicError = "Identity provider request failed",
  options: { method?: "POST" | "PUT"; refusals?: Record<string, string> } = {},
) {
  const baseUrl = normalizedSupabaseUrl(env.SERAMET_SUPABASE_URL);
  const apiKey = env.SERAMET_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!apiKey) {
    throw new ServerOperationError(
      "EXTERNAL_SERVICE_UNAVAILABLE",
      503,
      "Identity provider is unavailable",
    );
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: options.method ?? "POST",
      headers: {
        apikey: apiKey,
        "content-type": "application/json",
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    if (response.status >= 500) {
      throw new ServerOperationError(
        "EXTERNAL_SERVICE_UNAVAILABLE",
        503,
        "Sign-in service is temporarily unavailable. Please try again.",
      );
    }
    if (!response.ok) {
      const refusal = options.refusals
        ? ((await response.json().catch(() => ({}))) as { error_code?: string })
        : {};
      const message = options.refusals?.[refusal.error_code ?? ""];
      if (message) throw new ServerOperationError("VALIDATION_FAILED", 400, message);
      throw new ServerOperationError("AUTHENTICATION_REQUIRED", 401, publicError);
    }
    return (await response.json().catch(() => ({}))) as T;
  } catch (error) {
    if (error instanceof ServerOperationError) throw error;
    throw new ServerOperationError(
      "EXTERNAL_SERVICE_UNAVAILABLE",
      503,
      "Sign-in service is temporarily unavailable. Please try again.",
    );
  } finally {
    clearTimeout(timeout);
  }
}

async function throttleAccount(
  env: SerametEnv,
  action: string,
  subject: string,
  limit: number,
  windowSeconds: number,
) {
  const scope = await sha256(`${action}:${subject}`);
  await new DatabaseRateLimiter(env.SERAMET_DB!).consume(`public-auth:${scope}`, {
    bucket: action,
    limit,
    windowSeconds,
  });
}

async function throttle(
  env: SerametEnv,
  request: Request,
  action: string,
  limit: number,
  windowSeconds: number,
) {
  const ip =
    request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for") ?? "unknown";
  const scope = await sha256(`${action}:${ip.split(",")[0]?.trim()}`);
  await new DatabaseRateLimiter(env.SERAMET_DB!).consume(`public-auth:${scope}`, {
    bucket: action.split(":", 1)[0] ?? "public-auth",
    limit,
    windowSeconds,
  });
}

function sessionCookies(payload: SupabaseSessionPayload, env: SerametEnv) {
  const headers = new Headers({ "cache-control": "no-store" });
  if (!payload.access_token || !payload.refresh_token) return headers;
  const secure = resolveRuntimeConfiguration(env).productionLike ? "; Secure" : "";
  const accessSeconds = Math.max(60, Math.min(payload.expires_in ?? 3600, 3600));
  headers.append(
    "set-cookie",
    `seramet_access=${encodeURIComponent(payload.access_token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${accessSeconds}${secure}`,
  );
  headers.append(
    "set-cookie",
    `seramet_refresh=${encodeURIComponent(payload.refresh_token)}; HttpOnly; Path=/api/seramet/public/auth; SameSite=Strict; Max-Age=2592000${secure}`,
  );
  return headers;
}

export function appendClearedAccountCookies(headers: Headers, env: SerametEnv) {
  const secure = resolveRuntimeConfiguration(env).productionLike ? "; Secure" : "";
  headers.append(
    "set-cookie",
    `seramet_access=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure}`,
  );
  headers.append(
    "set-cookie",
    `seramet_refresh=; HttpOnly; Path=/api/seramet/public/auth; SameSite=Strict; Max-Age=0${secure}`,
  );
}

function clearSessionCookies(env: SerametEnv) {
  const headers = new Headers({ "cache-control": "no-store" });
  appendClearedAccountCookies(headers, env);
  return headers;
}

function readCookie(request: Request, name: string) {
  const cookie = request.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return undefined;
}

function assertSameOrigin(request: Request, env: SerametEnv) {
  const origin = request.headers.get("origin");
  if (origin && origin !== trustedOrigin(request, env)) {
    throw new ServerOperationError("PERMISSION_DENIED", 403, "Cross-origin authentication denied");
  }
}

function trustedOrigin(request: Request, env: SerametEnv) {
  if (!resolveRuntimeConfiguration(env).productionLike) {
    return new URL(request.url).origin;
  }
  return (env.SERAMET_PUBLIC_ORIGIN ?? new URL(request.url).origin).replace(/\/$/, "");
}

function normalizedSupabaseUrl(value?: string) {
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    throw new ServerOperationError(
      "EXTERNAL_SERVICE_UNAVAILABLE",
      503,
      "Identity provider is unavailable",
    );
  }
  if (url.protocol !== "https:") {
    throw new ServerOperationError(
      "EXTERNAL_SERVICE_UNAVAILABLE",
      503,
      "Identity provider is unavailable",
    );
  }
  return url.toString().replace(/\/$/, "");
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ServerOperationError("VALIDATION_FAILED", 400, "Invalid request");
  return result.data;
}

async function sha256(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type PublicAuthLoginStage =
  "request-validation" | "rate-limit" | "supabase-auth" | "session-cookie";

type PublicAuthAvailability = {
  databaseAvailability: "available" | "missing";
  requiredConfigAvailability: {
    identityProvider: "supabase" | "other" | "unconfigured";
    supabaseUrl: "configured" | "missing";
    publishableKey: "configured" | "missing";
    publicOrigin: "configured" | "missing";
  };
};

function publicAuthAvailability(env: SerametEnv): PublicAuthAvailability {
  return {
    databaseAvailability: env.SERAMET_DB ? "available" : "missing",
    requiredConfigAvailability: {
      identityProvider:
        env.SERAMET_IDENTITY_PROVIDER === "supabase"
          ? "supabase"
          : env.SERAMET_IDENTITY_PROVIDER
            ? "other"
            : "unconfigured",
      supabaseUrl: env.SERAMET_SUPABASE_URL?.trim() ? "configured" : "missing",
      publishableKey: env.SERAMET_SUPABASE_PUBLISHABLE_KEY?.trim() ? "configured" : "missing",
      publicOrigin: env.SERAMET_PUBLIC_ORIGIN?.trim() ? "configured" : "missing",
    },
  };
}

function logPublicAuthFailure(input: {
  env: SerametEnv;
  route: string;
  stage: PublicAuthLoginStage;
  correlationId: string;
  availability: PublicAuthAvailability;
  error: unknown;
}) {
  structuredServerLog({
    environment: resolveRuntimeConfiguration(input.env).environment,
    operation: "public-auth-login",
    result: "failed",
    correlationId: input.correlationId,
    metadata: {
      route: input.route,
      stage: input.stage,
      errorName: input.error instanceof Error ? input.error.name : typeof input.error,
      safeErrorCode:
        input.error instanceof ServerOperationError ? input.error.code : "INTERNAL_ERROR",
      databaseAvailability: input.availability.databaseAvailability,
      requiredConfigAvailability: input.availability.requiredConfigAvailability,
      stack: input.error instanceof Error ? input.error.stack : undefined,
    },
  });
}
