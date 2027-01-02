import type { AppRole } from "@/lib/app-context";
import type { ProviderRuntimeEnv } from "@/integrations/runtime-env";
import { LOCAL_PILOT_TENANT_ID, LOCAL_PILOT_USER_ID } from "@/platform/pilot-defaults";
import { mutationPermission, permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import {
  hydrateTenantConfiguration,
  readConfigurationRevision,
} from "@/server/database/authoritative-configuration";
import type { BranchScope, PermissionCode } from "@/platform/types";
import type { D1Database } from "@/server/database/d1";
import { retryAuthMetadata } from "@/server/auth-metadata-retry";
import {
  isLocalDevelopmentRequest,
  resolveRuntimeConfiguration,
  type ProductionRuntimeEnv,
} from "@/server/environment";
import { verifyExternalIdentity } from "@/server/identity/supabase-identity";
import { PosIdentityService, readCookie as readPosCookie } from "@/server/pos-auth-service";
import {
  applyStaffDevicePolicy,
  loadActorFacts,
  terminalPermissions,
} from "@/server/staff-device-policy";

export type ServerActor = {
  id: string;
  name: string;
  tenantId: string;
  sessionId?: string;
  deviceId?: string;
  roleIds: string[];
  permissions: PermissionCode[];
  assignedBranchIds: string[];
  assignedBranches: Array<{ id: string; name: string; isPrimary?: boolean }>;
  primaryBranchId?: string;
  branchScope: BranchScope;
  branchId: string;
  role: AppRole;
  branch: string;
  tokenId?: string;
  authLevel?: "FULL" | "POS_PIN" | "DEVELOPMENT";
  credentialChangeRequired?: boolean;
  salesTerminal?: boolean;
  kitchenStationIds?: string[];
};

export type SerametEnv = ProviderRuntimeEnv &
  ProductionRuntimeEnv & {
    SERAMET_DB?: D1Database;
    SERAMET_PRINT_SIGNING_KEY?: string;
    /** Emergency/rolling-upgrade stop for automatic release of uncertain KOTs. */
    SERAMET_PRINT_AUTO_RECOVERY_DISABLED?: string;
    SERAMET_GOOGLE_PLACES_API_KEY?: string;
    SERAMET_GOOGLE_PLACES_RECEIPT_BRANCHES?: string;
  };

export class SerametHttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

type JwtClaims = {
  sub: string;
  tid: string;
  sid: string;
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  iat?: number;
  jti?: string;
  deviceId?: string;
};

type SessionIdentityRow = {
  tenant_id: string;
  session_id: string;
  user_id: string;
  user_name: string;
  session_device_id: string | null;
  expires_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  token_version: number;
  password_version: number;
};

export async function authenticateSerametRequest(
  request: Request,
  env: SerametEnv,
): Promise<ServerActor> {
  // The configuration revision doesn't depend on who is asking, so it is read alongside the
  // identity checks instead of after them: one round trip fewer on every request.
  const revision =
    env.SERAMET_DB && (request.headers.has("authorization") || request.headers.has("cookie"))
      ? readConfigurationRevision(env.SERAMET_DB, unverifiedTenantHint(request))
      : undefined;
  const actor = await resolveSerametActor(request, env);
  authenticatedTenants.set(request, actor.tenantId);
  // Configuration is loaded per restaurant, so the actor's restaurant is made available here,
  // where every authenticated request first learns which restaurant it acts for.
  if (env.SERAMET_DB)
    await hydrateTenantConfiguration(env.SERAMET_DB, env, actor.tenantId, false, revision);
  return actor;
}

const authenticatedTenants = new WeakMap<Request, string>();

/**
 * The restaurant a request authenticated as, once it has; undefined for unauthenticated
 * requests. A configuration change recorded after the response bumps only that restaurant.
 */
export function authenticatedTenantOf(request: Request) {
  return authenticatedTenants.get(request);
}

async function resolveSerametActor(request: Request, env: SerametEnv): Promise<ServerActor> {
  const runtime = resolveRuntimeConfiguration(env);
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.match(/^Bearer\s+(.+)$/i)?.[1] ?? readCookie(request, "seramet_access");
  if (token) {
    if (!env.SERAMET_DB)
      throw new SerametHttpError(503, "Authoritative identity store unavailable");
    // Applies the staff device policy from the facts it reads with the session.
    return authenticateBearer(token, request, env.SERAMET_DB, runtime, env);
  }

  const posSession = readPosCookie(request, "seramet_pos_session");
  if (posSession) {
    if (!env.SERAMET_DB)
      throw new SerametHttpError(503, "Authoritative identity store unavailable");
    const actor = await new PosIdentityService(env.SERAMET_DB).authenticatePosSession(posSession);
    if (actor.credentialChangeRequired)
      throw new SerametHttpError(403, "Replace the temporary PIN before using Seramet");
    return applyStaffDevicePolicy(actor, env.SERAMET_DB);
  }

  if (isDevelopmentAuthRequest(request, env)) {
    return authenticateDevelopmentRequest(request, env);
  }

  throw new SerametHttpError(401, "Bearer authentication required");
}

export function authorizeSerametMutation(
  actor: ServerActor,
  action: string,
  tenantIdOrBranchId?: string,
  branchIdInput?: string,
) {
  if (
    actor.salesTerminal === false &&
    ["replaceState", "reviewKitchenPrintObligation", "requestKitchenReprint"].includes(action)
  ) {
    throw new SerametHttpError(403, "Use an enrolled sales terminal for this operation");
  }
  // Legacy snapshot attendance is not a geofenced, identity-bound timekeeping source.
  // Do not let authorized staff bypass the verified attendance API with old actions.
  if (action === "clockInEmployee" || action === "clockOutEmployee") {
    throw new SerametHttpError(
      410,
      "Legacy attendance mutations are disabled; use authenticated attendance punches",
    );
  }
  const requiredPermission = mutationPermission[action];
  if (!requiredPermission) throw new SerametHttpError(400, `Unknown transaction action: ${action}`);
  if (actor.salesTerminal === false && terminalPermissions.has(requiredPermission))
    throw new SerametHttpError(
      403,
      "Use an enrolled sales terminal for sales, invoicing or payment operations",
    );
  if (!actor.permissions.includes(requiredPermission)) {
    throw new SerametHttpError(403, `Permission ${requiredPermission} is required`);
  }

  const tenantId = branchIdInput ? tenantIdOrBranchId : actor.tenantId;
  const branchIdOrName = branchIdInput ?? tenantIdOrBranchId;
  if (tenantId && tenantId !== actor.tenantId) {
    throw new SerametHttpError(403, "Cross-tenant mutation denied");
  }
  if (!branchIdOrName) return;
  const branchId = resolveActorBranchId(actor, branchIdOrName);
  if (
    actor.salesTerminal === true &&
    terminalPermissions.has(requiredPermission) &&
    branchId !== actor.branchId
  ) {
    throw new SerametHttpError(403, "Sales commands must use your active branch");
  }
  if (branchId === actor.branchId) return;
  const canSwitchBranch = actor.permissions.includes(permissions.branchSwitch);
  if (!canSwitchBranch || !actor.assignedBranchIds.includes(branchId)) {
    throw new SerametHttpError(403, "Actor cannot mutate records outside the active branch");
  }
}

export function authorizeBranchRead(
  actor: ServerActor,
  tenantIdOrBranchId?: string,
  branchIdInput?: string,
) {
  const tenantId = branchIdInput ? tenantIdOrBranchId : actor.tenantId;
  const branchIdOrName = branchIdInput ?? tenantIdOrBranchId;
  if (tenantId && tenantId !== actor.tenantId) {
    throw new SerametHttpError(403, "Cross-tenant read denied");
  }
  if (!branchIdOrName || actor.branchScope.type === "ALL") return;
  const branchId = resolveActorBranchId(actor, branchIdOrName);
  if (branchId === actor.branchId) return;
  if (
    actor.permissions.includes(permissions.branchSwitch) &&
    actor.assignedBranchIds.includes(branchId)
  ) {
    return;
  }
  throw new SerametHttpError(403, "Actor cannot read records outside the active branch");
}

async function authenticateBearer(
  token: string,
  request: Request,
  db: D1Database,
  runtime: ReturnType<typeof resolveRuntimeConfiguration>,
  env: SerametEnv,
): Promise<ServerActor> {
  if (env.SERAMET_IDENTITY_PROVIDER === "supabase") {
    let identity;
    try {
      identity = await verifyExternalIdentity(token, env);
    } catch {
      throw new SerametHttpError(401, "Supabase session is invalid or expired");
    }
    const requestedTenantId =
      request.headers.get("x-seramet-tenant-id")?.trim() ||
      new URL(request.url).searchParams.get("tenant")?.trim();
    // The stored session comes with the link, so a routine request needs no separate read.
    const links = await db
      .prepare(
        `SELECT i.tenant_id,i.user_id,u.name AS user_name,u.password_version,
                i.last_authenticated_at,s.user_id AS session_user_id,s.expires_at AS session_expires_at
         FROM identity_accounts i
         JOIN users u ON u.tenant_id=i.tenant_id AND u.id=i.user_id AND u.active=1
         LEFT JOIN auth_sessions s ON s.tenant_id=i.tenant_id AND s.id=?
         WHERE i.provider=? AND i.subject=?
           AND (CAST(? AS text) IS NULL OR i.tenant_id=CAST(? AS text))
         ORDER BY i.tenant_id LIMIT 2`,
      )
      .bind(
        identity.sessionId,
        identity.provider,
        identity.subject,
        requestedTenantId ?? null,
        requestedTenantId ?? null,
      )
      .all<{
        tenant_id: string;
        user_id: string;
        user_name: string;
        password_version: number;
        last_authenticated_at: string | null;
        session_user_id: string | null;
        session_expires_at: string | null;
      }>();
    const memberships = links.results ?? [];
    if (!memberships.length) throw new SerametHttpError(403, "Identity is not linked to Seramet");
    if (!requestedTenantId && memberships.length > 1) {
      throw new SerametHttpError(409, "Tenant selection is required for this identity");
    }
    const membership = memberships[0]!;
    const stamp = new Date().toISOString();
    const authenticatedCutoff = new Date(Date.now() - 60_000).toISOString();
    let prefetched = true;
    await retryAuthMetadata(async () => {
      // The first attempt uses the session read with the link; a retry reads it again.
      const stored = prefetched
        ? membership.session_user_id && membership.session_expires_at
          ? {
              user_id: membership.session_user_id,
              expires_at: membership.session_expires_at,
              last_authenticated_at: membership.last_authenticated_at,
            }
          : null
        : await db
            .prepare(
              `SELECT s.user_id,s.expires_at,
                  (SELECT a.last_authenticated_at FROM identity_accounts a
                   WHERE a.tenant_id=s.tenant_id AND a.user_id=s.user_id
                     AND a.provider=? AND a.subject=?) AS last_authenticated_at
           FROM auth_sessions s WHERE s.tenant_id=? AND s.id=?`,
            )
            .bind(identity.provider, identity.subject, membership.tenant_id, identity.sessionId)
            .first<{ user_id: string; expires_at: string; last_authenticated_at: string | null }>();
      prefetched = false;
      if (stored && stored.user_id !== membership.user_id)
        throw new SerametHttpError(401, "Session identity mismatch");
      // Persist only new sessions or verified token refreshes. Authorization below
      // still reads the current revocation, credential, role and branch state.
      if (stored && Date.parse(stored.expires_at) >= identity.expiresAt * 1000) {
        // Keep the identity's authentication time current at minute resolution without
        // turning every routine read into a write.
        if (stored.last_authenticated_at && stored.last_authenticated_at >= authenticatedCutoff)
          return;
        await db
          .prepare(
            `UPDATE identity_accounts SET last_authenticated_at=?
             WHERE tenant_id=? AND user_id=? AND provider=? AND subject=?
               AND (last_authenticated_at IS NULL OR last_authenticated_at < ?)`,
          )
          .bind(
            stamp,
            membership.tenant_id,
            membership.user_id,
            identity.provider,
            identity.subject,
            authenticatedCutoff,
          )
          .run();
        return;
      }
      await db.batch([
        db
          .prepare(
            `INSERT INTO auth_sessions
            (tenant_id,id,user_id,device_id,issued_at,expires_at,revoked_at,last_seen_at,
             token_version,ip_hash,metadata_json)
           VALUES (?,?,?,?,?,?,NULL,?,?,NULL,?)
           ON CONFLICT(tenant_id,id) DO UPDATE SET expires_at=excluded.expires_at,last_seen_at=excluded.last_seen_at
           WHERE auth_sessions.expires_at < excluded.expires_at`,
          )
          .bind(
            membership.tenant_id,
            identity.sessionId,
            membership.user_id,
            null,
            new Date(identity.issuedAt * 1000).toISOString(),
            new Date(identity.expiresAt * 1000).toISOString(),
            stamp,
            membership.password_version,
            JSON.stringify({ provider: identity.provider }),
          ),
        db
          .prepare(
            `UPDATE identity_accounts SET last_authenticated_at=?
           WHERE tenant_id=? AND user_id=? AND provider=? AND subject=?`,
          )
          .bind(
            stamp,
            membership.tenant_id,
            membership.user_id,
            identity.provider,
            identity.subject,
          ),
      ]);
    });
    return authenticateStoredSession(request, db, {
      tenantId: membership.tenant_id,
      sessionId: identity.sessionId,
      userId: membership.user_id,
      ...(identity.tokenId ? { tokenId: identity.tokenId } : {}),
    });
  }

  const secret = runtime.jwtSecret;
  if (!secret || !runtime.jwtIssuer || !runtime.jwtAudience) {
    throw new SerametHttpError(503, "Production identity configuration is incomplete");
  }
  const claims = await verifyJwt(token, secret, runtime.jwtIssuer, runtime.jwtAudience);
  return authenticateStoredSession(request, db, {
    tenantId: claims.tid,
    sessionId: claims.sid,
    userId: claims.sub,
    ...(claims.deviceId ? { deviceId: claims.deviceId } : {}),
    ...(claims.jti ? { tokenId: claims.jti } : {}),
  });
}

async function authenticateStoredSession(
  request: Request,
  db: D1Database,
  identity: {
    tenantId: string;
    sessionId: string;
    userId: string;
    deviceId?: string;
    tokenId?: string;
  },
): Promise<ServerActor> {
  // The session (revocation, expiry, password version) and the actor's roles, branches, device
  // and station access are read together; every check below still runs on every request.
  const requestedBranchId = request.headers.get("x-seramet-branch-id")?.trim();
  const [session, facts] = await Promise.all([
    db
      .prepare(
        `SELECT s.tenant_id, s.id AS session_id, s.user_id, u.name AS user_name,
              s.device_id AS session_device_id, s.expires_at, s.revoked_at, s.last_seen_at,
              s.token_version, u.password_version
       FROM auth_sessions s
       JOIN users u ON u.tenant_id = s.tenant_id AND u.id = s.user_id
       WHERE s.tenant_id = ? AND s.id = ? AND s.user_id = ? AND u.active = 1
         AND u.employment_status = 'ACTIVE'
         AND (u.effective_from IS NULL OR u.effective_from <= ?)
         AND (u.effective_until IS NULL OR u.effective_until > ?)`,
      )
      .bind(
        identity.tenantId,
        identity.sessionId,
        identity.userId,
        new Date().toISOString(),
        new Date().toISOString(),
      )
      .first<SessionIdentityRow>(),
    loadActorFacts(db, {
      tenantId: identity.tenantId,
      userId: identity.userId,
      ...(identity.deviceId ? { deviceId: identity.deviceId } : {}),
      ...(requestedBranchId ? { branchId: requestedBranchId } : {}),
    }),
  ]);
  if (!session || session.revoked_at)
    throw new SerametHttpError(401, "Session is invalid or revoked");
  if (Date.parse(session.expires_at) <= Date.now())
    throw new SerametHttpError(401, "Session expired");
  if (session.token_version !== session.password_version) {
    throw new SerametHttpError(401, "Session was invalidated by a credential change");
  }

  const tokenDeviceId = identity.deviceId ?? session.session_device_id ?? undefined;
  if (session.session_device_id && identity.deviceId !== session.session_device_id) {
    throw new SerametHttpError(401, "Token device does not match the session device");
  }
  // A session bound to a device is refused above unless the token names that same device, so
  // the device read with the facts (the token's) is the one to check.
  if (tokenDeviceId && !facts.device) throw new SerametHttpError(401, "Device is not active");

  const roles = facts.roles;
  const assignedBranches = facts.branches;
  if (!assignedBranches.length)
    throw new SerametHttpError(403, "User has no active branch assignment");
  const normalizedBranches = assignedBranches.map((candidate, index) => ({
    id: candidate.id,
    name: candidate.name,
    isPrimary:
      candidate.is_primary === 1 ||
      (!assignedBranches.some((row) => row.is_primary === 1) && index === 0),
  }));
  const primaryBranch = normalizedBranches.find((candidate) => candidate.isPrimary)!;
  const actorPermissions = facts.permissionCodes;
  const canUseAllScope = actorPermissions.includes(permissions.tenantScopeAllBranches);
  const canSwitchBranch = actorPermissions.includes(permissions.branchSwitch);
  const requestedBranch = requestedBranchId
    ? normalizedBranches.find((candidate) => candidate.id === requestedBranchId)
    : undefined;
  if (requestedBranchId && !requestedBranch) {
    throw new SerametHttpError(403, "Requested branch is not assigned to this user");
  }
  if (requestedBranch && requestedBranch.id !== primaryBranch.id && !canSwitchBranch) {
    throw new SerametHttpError(403, "Branch switching permission is required");
  }
  const branch = requestedBranch ?? primaryBranch;
  const wantsAll = request.headers.get("x-seramet-branch-scope") === "ALL";
  if (wantsAll && (!canUseAllScope || !canSwitchBranch)) {
    throw new SerametHttpError(403, "All-branch scope requires branch switching authority");
  }
  const seenCutoff = new Date(Date.now() - 60_000).toISOString();
  if (!session.last_seen_at || session.last_seen_at < seenCutoff) {
    await retryAuthMetadata(async () => {
      const latest = await db
        .prepare("SELECT last_seen_at FROM auth_sessions WHERE tenant_id=? AND id=?")
        .bind(session.tenant_id, session.session_id)
        .first<{ last_seen_at: string | null }>();
      if (latest?.last_seen_at && latest.last_seen_at >= seenCutoff) return;
      await db
        .prepare(
          "UPDATE auth_sessions SET last_seen_at=? WHERE tenant_id=? AND id=? AND (last_seen_at IS NULL OR last_seen_at < ?)",
        )
        .bind(new Date().toISOString(), session.tenant_id, session.session_id, seenCutoff)
        .run();
    });
  }

  const actor: ServerActor = {
    id: session.user_id,
    name: session.user_name,
    tenantId: session.tenant_id,
    sessionId: session.session_id,
    ...(tokenDeviceId ? { deviceId: tokenDeviceId } : {}),
    roleIds: roles.map((role) => role.id),
    permissions: actorPermissions,
    assignedBranchIds: normalizedBranches.map((candidate) => candidate.id),
    assignedBranches: normalizedBranches,
    primaryBranchId: primaryBranch.id,
    branchScope: wantsAll
      ? { type: "ALL" as const }
      : { type: "BRANCH" as const, branchId: branch.id },
    branchId: branch.id,
    role: roles[0]?.name ?? "Configured user",
    branch: branch.name,
    ...(identity.tokenId ? { tokenId: identity.tokenId } : {}),
    authLevel: "FULL",
  };
  return applyStaffDevicePolicy(actor, db, facts);
}

async function authenticateDevelopmentRequest(
  request: Request,
  env: SerametEnv,
): Promise<ServerActor> {
  const tenantId =
    request.headers.get("x-seramet-tenant-id") ??
    (env.SERAMET_DB ? await firstActiveTenantId(env.SERAMET_DB) : undefined) ??
    LOCAL_PILOT_TENANT_ID;
  const repository = env.SERAMET_DB
    ? await hydrateTenantConfiguration(env.SERAMET_DB, env, tenantId)
    : getConfigurationRepository();
  const state = repository.snapshot();
  const userId =
    request.headers.get("x-seramet-user-id") ??
    state.users.find((user) => user.tenantId === tenantId && user.active)?.id ??
    LOCAL_PILOT_USER_ID;
  const session = repository.getUserSession(tenantId, userId);
  const assignedBranches = session.assignedBranchIds.map((id) => ({
    id,
    name: repository.getBranch(tenantId, id).name,
    isPrimary: id === (session.primaryBranchId ?? session.assignedBranchIds[0]),
  }));
  const primaryBranch =
    assignedBranches.find((candidate) => candidate.isPrimary) ?? assignedBranches[0];
  const requestedBranchId = request.headers.get("x-seramet-branch-id")?.trim();
  const canUseAllScope = session.permissions.includes(permissions.tenantScopeAllBranches);
  const canSwitchBranch = session.permissions.includes(permissions.branchSwitch);
  const requestedBranch = requestedBranchId
    ? assignedBranches.find((candidate) => candidate.id === requestedBranchId)
    : undefined;
  if (!primaryBranch) throw new SerametHttpError(403, "User has no assigned branch");
  if (requestedBranchId && !requestedBranch) {
    throw new SerametHttpError(403, "Requested branch is not assigned to this user");
  }
  if (requestedBranch && requestedBranch.id !== primaryBranch.id && !canSwitchBranch) {
    throw new SerametHttpError(403, "Branch switching permission is required");
  }
  const branch = requestedBranch ?? primaryBranch;
  const wantsAll = request.headers.get("x-seramet-branch-scope") === "ALL";
  if (wantsAll && (!canUseAllScope || !canSwitchBranch)) {
    throw new SerametHttpError(403, "All-branch scope requires branch switching authority");
  }
  return {
    id: session.id,
    name: session.name,
    tenantId,
    roleIds: session.roleIds,
    permissions: session.permissions,
    assignedBranchIds: session.assignedBranchIds,
    assignedBranches,
    primaryBranchId: primaryBranch.id,
    branchScope: wantsAll ? { type: "ALL" } : { type: "BRANCH", branchId: branch.id },
    branchId: branch.id,
    role: session.roleNames[0] ?? "Configured user",
    branch: branch.name,
    authLevel: "DEVELOPMENT",
  };
}

/** True only for a local request to a development server with development auth enabled. */
export function isDevelopmentAuthRequest(request: Request, env: SerametEnv) {
  const runtime = resolveRuntimeConfiguration(env);
  return (
    runtime.environment === "development" &&
    runtime.devAuthEnabled &&
    isLocalDevelopmentRequest(request, env) &&
    request.headers.get("x-seramet-dev-auth") === "enabled"
  );
}

/** Local development only: the restaurant a request without an explicit tenant acts for. */
export async function firstActiveTenantId(db: D1Database) {
  const row = await db
    .prepare("SELECT id FROM tenants WHERE active = 1 ORDER BY created_at,id LIMIT 1")
    .first<{ id: string }>();
  return row?.id;
}

async function verifyJwt(token: string, secret: string, issuer: string, audience: string) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new SerametHttpError(401, "Malformed bearer token");
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
  let header: { alg?: string; typ?: string };
  let claims: Partial<JwtClaims>;
  try {
    header = JSON.parse(decodeBase64UrlText(encodedHeader)) as { alg?: string; typ?: string };
    claims = JSON.parse(decodeBase64UrlText(encodedPayload)) as Partial<JwtClaims>;
  } catch {
    throw new SerametHttpError(401, "Malformed bearer token");
  }
  if (header.alg !== "HS256") throw new SerametHttpError(401, "Unsupported token algorithm");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    decodeBase64Url(encodedSignature),
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  if (!valid) throw new SerametHttpError(401, "Invalid bearer token signature");
  if (!claims.sub || !claims.tid || !claims.sid || !claims.iss || !claims.aud || !claims.exp) {
    throw new SerametHttpError(401, "Bearer token claims are incomplete");
  }
  if (claims.iss !== issuer) throw new SerametHttpError(401, "Bearer token issuer mismatch");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(audience))
    throw new SerametHttpError(401, "Bearer token audience mismatch");
  const now = Math.floor(Date.now() / 1000);
  if (claims.exp <= now) throw new SerametHttpError(401, "Bearer token expired");
  if (claims.nbf && claims.nbf > now + 30)
    throw new SerametHttpError(401, "Bearer token not active");
  return claims as JwtClaims;
}

function resolveActorBranchId(actor: ServerActor, branchIdOrName: string) {
  const input = branchIdOrName.trim();
  const branch = actor.assignedBranches.find(
    (candidate) => candidate.id === input || candidate.name.toLowerCase() === input.toLowerCase(),
  );
  if (branch) return branch.id;
  if (actor.permissions.includes(permissions.tenantScopeAllBranches)) {
    try {
      return getConfigurationRepository().resolveBranch(actor.tenantId, input).id;
    } catch {
      return input;
    }
  }
  return input;
}

/**
 * The restaurant named in an access token, read without verifying it. It only chooses which
 * revision row to read early; the verified actor decides everything else, and a wrong hint
 * costs one extra read.
 */
function unverifiedTenantHint(request: Request) {
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.match(/^Bearer\s+(.+)$/i)?.[1] ?? readCookie(request, "seramet_access");
  const payload = token?.split(".")[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(decodeBase64UrlText(payload)) as { tid?: unknown };
    return typeof claims.tid === "string" && claims.tid.length <= 128 ? claims.tid : undefined;
  } catch {
    return undefined;
  }
}

function decodeBase64UrlText(value: string) {
  return new TextDecoder().decode(decodeBase64Url(value));
}

function decodeBase64Url(value: string) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function readCookie(request: Request, name: string) {
  const cookie = request.headers.get("cookie");
  if (!cookie) return undefined;
  for (const part of cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    return value ? decodeURIComponent(value) : undefined;
  }
  return undefined;
}
