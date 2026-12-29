import { employeeAccess, setEmployeeExtraPermissions } from "@/server/employee-extra-permissions";
import { z } from "zod";
import { authenticateSerametRequest, type SerametEnv } from "@/lib/seramet-auth";
import { resolveRuntimeConfiguration } from "@/server/environment";
import { ServerOperationError } from "@/server/errors";
import {
  clearPosSessionCookie,
  PosIdentityService,
  requireFullAuthentication,
  posSessionCookie,
  readCookie,
} from "@/server/pos-auth-service";
import { DatabaseRateLimiter } from "@/server/rate-limit";
import { appendClearedAccountCookies } from "@/server/supabase-auth-api";
import { permissions } from "@/platform/permissions";
import { invalidateAuthoritativeConfiguration } from "@/server/database/authoritative-configuration";
import {
  createEmployeeInvitation,
  revokeEmployeeInvitation,
  employeeInvitationStatus,
} from "@/server/employee-invitations";
import { staffStationAccess } from "@/server/staff-station-access";
import { applyStaffDevicePolicy } from "@/server/staff-device-policy";

const employeeLoginSchema = z
  .object({
    identifier: z.string().trim().min(2).max(254),
    pin: z.string().regex(/^\d{4}(?:\d{2})?$/),
  })
  .strict();
const completePinSchema = z
  .object({
    currentPin: z.string().regex(/^\d{4}(?:\d{2})?$/),
    pin: z.string().regex(/^\d{4}(?:\d{2})?$/),
    pinConfirmation: z.string().regex(/^\d{4}(?:\d{2})?$/),
  })
  .strict();

// Every employee needs an email (to be invited to sign in) and a phone number.
const employeeContact = {
  email: z.string().trim().email().max(254),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[0-9][0-9 ()-]{6,19}$/),
};

const employeeCreateSchema = z
  .object({
    idempotencyKey: z.string().trim().min(16).max(160),
    fullName: z.string().trim().min(2).max(120),
    // Empty means "use the next code with the business's prefix".
    employeeCode: z.union([z.literal(""), z.string().trim().min(2).max(40)]).default(""),
    ...employeeContact,
    jobTitle: z.string().trim().min(2).max(100),
    roleId: z.string().trim().min(1).max(120),
    assignedBranchIds: z.array(z.string().trim().min(1).max(120)).min(1).max(100),
    primaryBranchId: z.string().trim().min(1).max(120),
    pin: z.string().regex(/^\d{4}(?:\d{2})?$/),
    pinConfirmation: z.string().regex(/^\d{4}(?:\d{2})?$/),
    effectiveFrom: z.string().datetime({ offset: true }),
    effectiveUntil: z.string().datetime({ offset: true }).optional(),
    temporaryPin: z.boolean().optional(),
  })
  .strict();

const employeeUpdateSchema = z
  .object({
    fullName: z.string().trim().min(2).max(120),
    employeeCode: z.string().trim().min(2).max(40),
    ...employeeContact,
    jobTitle: z.string().trim().min(2).max(100),
    // Optional only so the account owner, whose role is fixed, can edit their own details.
    roleId: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

const employmentSchema = z
  .object({
    reason: z.enum(["RESIGNED", "DISMISSED", "CONTRACT_ENDED", "OTHER", "REINSTATED"]),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

const resetPinSchema = z
  .object({
    pin: z.string().regex(/^\d{4}(?:\d{2})?$/),
    pinConfirmation: z.string().regex(/^\d{4}(?:\d{2})?$/),
    reason: z.string().trim().min(8).max(500),
    temporary: z.boolean().optional(),
  })
  .strict();

const extraPermissionsSchema = z
  .object({
    permissions: z.array(z.string().max(120)).max(400),
    basePermissions: z.array(z.string().max(120)).max(400),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();
const ownershipTransferSchema = z
  .object({
    targetUserId: z.string().trim().min(1).max(120),
    confirmation: z.literal("TRANSFER OWNERSHIP"),
    reason: z.string().trim().min(8).max(500),
  })
  .strict();

export async function handleIdentityDeviceApi(request: Request, env: SerametEnv) {
  const url = new URL(request.url);
  if (!isHandledPath(url.pathname)) return null;
  if (
    url.pathname === "/api/seramet/public/device/startup" &&
    request.method === "GET" &&
    !readCookie(request, "seramet_device")
  ) {
    return Response.json({ ok: true, state: "UNREGISTERED" }, { headers: noStore() });
  }
  if (!env.SERAMET_DB)
    throw new ServerOperationError(
      "DATABASE_UNAVAILABLE",
      503,
      "Authoritative identity store unavailable",
    );
  const service = new PosIdentityService(env.SERAMET_DB);
  const secure = resolveRuntimeConfiguration(env).productionLike;

  if (url.pathname === "/api/seramet/public/device/startup" && request.method === "GET") {
    const startup = await service.deviceStartup(readCookie(request, "seramet_device"));
    return Response.json({ ok: true, ...startup }, { headers: noStore() });
  }

  if (url.pathname === "/api/seramet/public/employee/login" && request.method === "POST") {
    assertSameOrigin(request, env);
    const body = parse(employeeLoginSchema, await request.json().catch(() => null));
    const deviceCredential = readCookie(request, "seramet_device");
    const networkHash = await hashNetworkSignal(request);
    await new DatabaseRateLimiter(env.SERAMET_DB).consume(
      `pos-login:${await digest(`${deviceCredential?.slice(0, 80) ?? "unknown"}:${body.identifier.toLowerCase()}:${networkHash}`)}`,
      { bucket: "pos-login", limit: 15, windowSeconds: 15 * 60 },
    );
    const login = await service.loginEmployee(
      deviceCredential,
      body.identifier,
      body.pin,
      networkHash,
      {
        // Without an enrolled till a PIN is guessable from anywhere, so these attempts are also
        // capped per network and per identifier, on top of the per-account lockout.
        beforeAnyDeviceAttempt: async () => {
          const limiter = new DatabaseRateLimiter(env.SERAMET_DB!);
          await limiter.consume(`pos-login-any-device-network:${networkHash}`, {
            bucket: "pos-login-any-device-network",
            limit: 30,
            windowSeconds: 15 * 60,
          });
          await limiter.consume(
            `pos-login-any-device-identifier:${await digest(body.identifier.toLowerCase())}`,
            { bucket: "pos-login-any-device-identifier", limit: 10, windowSeconds: 15 * 60 },
          );
        },
      },
    );
    const headers = noStore();
    // An old administrator cookie must not override the newly authenticated employee.
    appendClearedAccountCookies(headers, env);
    headers.append("set-cookie", posSessionCookie(login.token, secure));
    return Response.json(
      {
        ok: true,
        employee: login.employee,
        mustChangePin: login.mustChangePin,
        pinLength: login.pinLength,
        expiresAt: login.expiresAt,
        anyDevice: login.anyDevice,
        nextPath: (login.anyDevice
          ? await applyStaffDevicePolicy(
              await service.authenticatePosSession(login.token),
              env.SERAMET_DB,
            )
          : await service.authenticatePosSession(login.token)
        ).permissions.includes(permissions.posAccess)
          ? "/pos"
          : "/attendance",
      },
      { headers },
    );
  }

  if (url.pathname === "/api/seramet/public/employee/change-pin" && request.method === "POST") {
    assertSameOrigin(request, env);
    const token = readCookie(request, "seramet_pos_session");
    if (!token)
      throw new ServerOperationError("PERMISSION_DENIED", 401, "Employee sign-in is required");
    const actor = await service.authenticatePosSession(token);
    await new DatabaseRateLimiter(env.SERAMET_DB).consume(
      `pin-completion:${actor.tenantId}:${actor.id}`,
      { bucket: "pin-completion", limit: 5, windowSeconds: 15 * 60 },
    );
    await service.changeOwnPin(
      token,
      readCookie(request, "seramet_device"),
      parse(completePinSchema, await request.json().catch(() => null)),
    );
    const headers = noStore();
    headers.append("set-cookie", clearPosSessionCookie(secure));
    return Response.json({ ok: true, reauthenticationRequired: true }, { headers });
  }

  if (url.pathname === "/api/seramet/public/employee/logout" && request.method === "POST") {
    assertSameOrigin(request, env);
    const token = readCookie(request, "seramet_pos_session");
    if (token) await service.logoutPosSession(token);
    const headers = noStore();
    headers.append("set-cookie", clearPosSessionCookie(secure));
    return Response.json({ ok: true }, { headers });
  }

  if (url.pathname === "/api/seramet/employees" && request.method === "GET") {
    const actor = await authenticateSerametRequest(request, env);
    const [employees, next] = await Promise.all([
      service.listEmployees(actor),
      service.nextEmployeeCode(actor.tenantId),
    ]);
    return Response.json(
      { ok: true, employees, codePrefix: next.prefix, nextCode: next.code },
      { headers: noStore() },
    );
  }

  if (url.pathname === "/api/seramet/employees/code-prefix" && request.method === "PUT") {
    assertSameOrigin(request, env);
    const actor = await authenticateSerametRequest(request, env);
    const body = parse(
      z.object({ prefix: z.string().trim().min(1).max(20) }).strict(),
      await request.json().catch(() => null),
    );
    const next = await service.setEmployeeCodePrefix(actor, body.prefix);
    return Response.json(
      { ok: true, codePrefix: next.prefix, nextCode: next.code },
      { headers: noStore() },
    );
  }

  if (url.pathname === "/api/seramet/employees" && request.method === "POST") {
    assertSameOrigin(request, env);
    const actor = await authenticateSerametRequest(request, env);
    await new DatabaseRateLimiter(env.SERAMET_DB).consume(
      `employee-create:${actor.tenantId}:${actor.id}`,
      { bucket: "employee-create", limit: 15, windowSeconds: 60 },
    );
    const body = parse(employeeCreateSchema, await request.json().catch(() => null));
    const employee = await service.createEmployee(actor, body);
    await invalidateAuthoritativeConfiguration(env.SERAMET_DB, actor.tenantId);
    return Response.json({ ok: true, employee }, { status: 201, headers: noStore() });
  }
  const employment = /^\/api\/seramet\/employees\/([^/]+)\/(end-employment|reinstate)$/.exec(
    url.pathname,
  );
  if (employment && request.method === "POST") {
    assertSameOrigin(request, env);
    const actor = await authenticateSerametRequest(request, env);
    const body = parse(employmentSchema, await request.json().catch(() => null));
    const result = await service.setEmploymentEnded(actor, decodeURIComponent(employment[1]!), {
      ended: employment[2] === "end-employment",
      reason: body.reason,
      note: body.note,
    });
    await invalidateAuthoritativeConfiguration(env.SERAMET_DB, actor.tenantId);
    return Response.json({ ok: true, ...result }, { headers: noStore() });
  }
  const employeeRoute = /^\/api\/seramet\/employees\/([^/]+)$/.exec(url.pathname);
  if (employeeRoute && request.method === "PATCH" && employeeRoute[1] !== "creation-attempts") {
    assertSameOrigin(request, env);
    const actor = await authenticateSerametRequest(request, env);
    const body = parse(employeeUpdateSchema, await request.json().catch(() => null));
    const employee = await service.updateEmployee(
      actor,
      decodeURIComponent(employeeRoute[1]!),
      body,
    );
    await invalidateAuthoritativeConfiguration(env.SERAMET_DB, actor.tenantId);
    return Response.json({ ok: true, employee }, { headers: noStore() });
  }
  const extraAccess = /^\/api\/seramet\/employees\/([^/]+)\/extra-permissions$/.exec(url.pathname);
  if (extraAccess && ["GET", "PUT"].includes(request.method)) {
    if (request.method !== "GET") assertSameOrigin(request, env);
    const actor = await authenticateSerametRequest(request, env);
    const employeeId = decodeURIComponent(extraAccess[1]!);
    if (request.method === "GET")
      return Response.json(
        { ok: true, access: await employeeAccess(env.SERAMET_DB, actor, employeeId) },
        { headers: noStore() },
      );
    const body = parse(extraPermissionsSchema, await request.json().catch(() => null));
    const access = await setEmployeeExtraPermissions(env.SERAMET_DB, actor, employeeId, body);
    await invalidateAuthoritativeConfiguration(env.SERAMET_DB, actor.tenantId);
    return Response.json({ ok: true, access }, { headers: noStore() });
  }
  const creationAttempt = /^\/api\/seramet\/employees\/creation-attempts\/([^/]+)$/.exec(
    url.pathname,
  );
  if (creationAttempt && request.method === "GET") {
    const actor = await authenticateSerametRequest(request, env);
    requireFullAuthentication(actor);
    if (
      !actor.permissions.includes(permissions.usersManage) ||
      !actor.permissions.includes(permissions.employeeCredentialsManage)
    )
      throw new ServerOperationError(
        "PERMISSION_DENIED",
        403,
        "Employee management permissions are required",
      );
    const row = await env.SERAMET_DB.prepare(
      "SELECT a.response_json FROM employee_creation_attempts a WHERE a.tenant_id=? AND a.idempotency_key=? AND a.created_by=? AND (?='ALL' OR EXISTS(SELECT 1 FROM user_branches ub WHERE ub.tenant_id=a.tenant_id AND ub.user_id=json_extract(a.response_json,'$.id') AND ub.branch_id=?))",
    )
      .bind(
        actor.tenantId,
        decodeURIComponent(creationAttempt[1]!),
        actor.id,
        actor.branchScope.type,
        actor.branchId,
      )
      .first<{ response_json: string }>();
    return Response.json(
      { ok: true, found: Boolean(row), employee: row ? JSON.parse(row.response_json) : null },
      { headers: noStore() },
    );
  }

  const stationAccess = /^\/api\/seramet\/employees\/([^/]+)\/stations$/.exec(url.pathname);
  if (stationAccess && ["GET", "PUT"].includes(request.method)) {
    if (request.method !== "GET") assertSameOrigin(request, env);
    return staffStationAccess(
      request,
      env,
      await authenticateSerametRequest(request, env),
      decodeURIComponent(stationAccess[1]!),
    );
  }
  const invitation = /^\/api\/seramet\/employees\/([^/]+)\/invitation$/.exec(url.pathname);
  if (invitation && ["GET", "POST", "DELETE"].includes(request.method)) {
    if (request.method !== "GET") assertSameOrigin(request, env);
    const actor = await authenticateSerametRequest(request, env);
    if (request.method === "GET")
      return employeeInvitationStatus(env, actor, decodeURIComponent(invitation[1]!));
    return request.method === "POST"
      ? createEmployeeInvitation(request, env, actor, decodeURIComponent(invitation[1]!))
      : revokeEmployeeInvitation(env, actor, decodeURIComponent(invitation[1]!));
  }
  const pinReset = /^\/api\/seramet\/employees\/([^/]+)\/pin-reset$/.exec(url.pathname);
  if (pinReset && request.method === "POST") {
    assertSameOrigin(request, env);
    const actor = await authenticateSerametRequest(request, env);
    const body = parse(resetPinSchema, await request.json().catch(() => null));
    await service.resetPin(actor, decodeURIComponent(pinReset[1]!), body);
    return Response.json({ ok: true }, { headers: noStore() });
  }

  if (url.pathname === "/api/seramet/owners/transfer" && request.method === "POST") {
    assertSameOrigin(request, env);
    const actor = await authenticateSerametRequest(request, env);
    const body = parse(ownershipTransferSchema, await request.json().catch(() => null));
    const result = await service.transferOwnership(actor, body);
    return Response.json({ ok: true, transfer: result }, { headers: noStore() });
  }

  return new Response(null, { status: 405 });
}

function isHandledPath(pathname: string) {
  return (
    pathname === "/api/seramet/public/device/startup" ||
    pathname === "/api/seramet/public/employee/login" ||
    pathname === "/api/seramet/public/employee/logout" ||
    pathname === "/api/seramet/public/employee/change-pin" ||
    pathname === "/api/seramet/employees" ||
    /^\/api\/seramet\/employees\/[^/]+$/.test(pathname) ||
    /^\/api\/seramet\/employees\/[^/]+\/invitation$/.test(pathname) ||
    /^\/api\/seramet\/employees\/[^/]+\/stations$/.test(pathname) ||
    /^\/api\/seramet\/employees\/[^/]+\/extra-permissions$/.test(pathname) ||
    /^\/api\/seramet\/employees\/creation-attempts\/[^/]+$/.test(pathname) ||
    pathname === "/api/seramet/owners/transfer" ||
    /^\/api\/seramet\/employees\/[^/]+\/pin-reset$/.test(pathname) ||
    /^\/api\/seramet\/employees\/[^/]+\/(end-employment|reinstate)$/.test(pathname)
  );
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ServerOperationError("VALIDATION_FAILED", 400, "Invalid request");
  return result.data;
}

function assertSameOrigin(request: Request, env: SerametEnv) {
  const actual = request.headers.get("origin");
  const expected = resolveRuntimeConfiguration(env).productionLike
    ? env.SERAMET_PUBLIC_ORIGIN?.replace(/\/$/, "")
    : new URL(request.url).origin;
  if (!expected || (actual && actual !== expected))
    throw new ServerOperationError("PERMISSION_DENIED", 403, "Cross-origin request denied");
}

export async function hashNetworkSignal(request: Request) {
  const value =
    request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for") ?? "unknown";
  return digest(value.split(",")[0]!.trim());
}

async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function noStore() {
  return new Headers({ "cache-control": "no-store", "content-type": "application/json" });
}
