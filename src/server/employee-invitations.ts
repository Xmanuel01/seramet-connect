import { z } from "zod";
import {
  authorizeBranchRead,
  SerametHttpError,
  type ServerActor,
  type SerametEnv,
} from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import { PosIdentityService, requireFullAuthentication } from "@/server/pos-auth-service";
import { invalidateAuthoritativeConfiguration } from "@/server/database/authoritative-configuration";
import { verifyExternalIdentity } from "@/server/identity/supabase-identity";
import { DatabaseRateLimiter } from "@/server/rate-limit";

const response = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
function fail(status: number, message: string): never {
  throw new SerametHttpError(status, message);
}
/**
 * Supabase's newer secret keys (sb_secret_...) go only in the apikey header; the gateway
 * rejects them as a Bearer token. The legacy admin key is a JWT and goes in both.
 */
export function invitationKeyHeaders(rawKey: string): Record<string, string> {
  const key = rawKey.trim();
  return key.startsWith("eyJ") ? { apikey: key, authorization: `Bearer ${key}` } : { apikey: key };
}
function setup(env: SerametEnv) {
  if (
    env.SERAMET_IDENTITY_PROVIDER !== "supabase" ||
    !env.SERAMET_SUPABASE_INVITATION_SECRET ||
    !env.SERAMET_SUPABASE_PUBLISHABLE_KEY ||
    !env.SERAMET_SUPABASE_URL ||
    !env.SERAMET_PUBLIC_ORIGIN
  )
    fail(
      503,
      "Email invitations aren't set up on this server yet, so no invitation was sent. The employee can still sign in at the POS with their code and PIN.",
    );
  const url = new URL(env.SERAMET_SUPABASE_URL),
    origin = new URL(env.SERAMET_PUBLIC_ORIGIN);
  if (
    url.protocol !== "https:" ||
    origin.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/"
  )
    fail(503, "Staff invitation configuration is invalid.");
  return { base: url.origin, origin: origin.origin };
}
export async function createEmployeeInvitation(
  request: Request,
  env: SerametEnv,
  actor: ServerActor,
  userId: string,
) {
  requireFullAuthentication(actor);
  if (
    !actor.permissions.includes(permissions.usersManage) ||
    !actor.permissions.includes(permissions.employeeCredentialsManage)
  )
    fail(403, "Employee administration permission is required.");
  const body = z
    .object({ idempotencyKey: z.string().uuid() })
    .strict()
    .safeParse(await request.json().catch(() => null));
  if (!body.success) fail(400, "Invalid invitation request.");
  const db = env.SERAMET_DB!;
  const employee = await db
    .prepare(
      "SELECT u.id,u.email,p.branch_id primary_branch_id FROM users u JOIN user_primary_branches p ON p.tenant_id=u.tenant_id AND p.user_id=u.id WHERE u.tenant_id=? AND u.id=? AND u.active=1 AND u.employment_status='ACTIVE' AND (u.effective_from IS NULL OR u.effective_from<=?) AND (u.effective_until IS NULL OR u.effective_until>?)",
    )
    .bind(actor.tenantId, userId, new Date().toISOString(), new Date().toISOString())
    .first<{ id: string; email: string | null; primary_branch_id: string }>();
  if (!employee) fail(404, "Active employee not found.");
  authorizeBranchRead(actor, actor.tenantId, employee.primary_branch_id);
  const email = z.string().email().max(254).safeParse(employee.email);
  if (!email.success)
    fail(422, "An individual verified email address is required for phone access.");
  const prior = await db
    .prepare(
      "SELECT id,user_id,status,email FROM employee_account_invitations WHERE tenant_id=? AND actor_id=? AND request_key=?",
    )
    .bind(actor.tenantId, actor.id, body.data.idempotencyKey)
    .first<{ id: string; user_id: string; status: string; email: string }>();
  if (prior) {
    if (prior.user_id !== userId || prior.email !== email.data.toLowerCase())
      fail(409, "Invitation key was used with different employee details.");
    return response({ ok: true, id: prior.id, status: prior.status, repeated: true });
  }
  const config = setup(env);
  const assignmentRows = await db
    .prepare(
      "SELECT branch_id FROM user_branches WHERE tenant_id=? AND user_id=? ORDER BY branch_id",
    )
    .bind(actor.tenantId, userId)
    .all<{ branch_id: string }>();
  const branches = JSON.stringify({
    primary: employee.primary_branch_id,
    assigned: (assignmentRows.results ?? []).map((row) => row.branch_id),
  });
  await new DatabaseRateLimiter(db).consume(`employee-invite:${actor.tenantId}:${actor.id}`, {
    bucket: "staff-invite",
    limit: 10,
    windowSeconds: 3600,
  });
  const link = await db
    .prepare(
      "SELECT subject FROM identity_accounts WHERE tenant_id=? AND user_id=? AND provider='supabase'",
    )
    .bind(actor.tenantId, userId)
    .first();
  if (link)
    fail(
      409,
      "This employee already has a linked account. Use the existing account; do not relink by email.",
    );
  const pending = await db
    .prepare(
      "SELECT id FROM employee_account_invitations WHERE tenant_id=? AND user_id=? AND status IN ('PREPARING','PENDING','ACCEPTING')",
    )
    .bind(actor.tenantId, userId)
    .first();
  if (pending) fail(409, "An invitation is outstanding. Revoke it before issuing another.");
  const id = crypto.randomUUID(),
    stamp = new Date().toISOString();
  try {
    await db.batch([
      db
        .prepare(
          "INSERT INTO employee_account_invitations(tenant_id,id,user_id,actor_id,email,request_key,branches_json,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?,'PREPARING',?,?)",
        )
        .bind(
          actor.tenantId,
          id,
          userId,
          actor.id,
          email.data.toLowerCase(),
          body.data.idempotencyKey,
          branches,
          stamp,
          new Date(Date.now() + 86400000).toISOString(),
        ),
      db
        .prepare(
          "INSERT INTO staff_access_events(tenant_id,id,entity_type,entity_id,version,actor_id,branch_id,event_type,at,details_json) VALUES(?,?,'INVITATION',?,0,?,?,'INVITATION_PREPARING',?,?)",
        )
        .bind(
          actor.tenantId,
          crypto.randomUUID(),
          id,
          actor.id,
          employee.primary_branch_id,
          stamp,
          JSON.stringify({ employeeId: userId }),
        ),
    ]);
  } catch (error) {
    if (error instanceof Error && /UNIQUE|unique constraint/.test(error.message))
      fail(409, "Another invitation is already being prepared.");
    throw error;
  }
  try {
    const address = email.data.toLowerCase();
    const redirect = encodeURIComponent(`${config.origin}/staff-login?invitation=${id}`);
    const headers = {
      ...invitationKeyHeaders(env.SERAMET_SUPABASE_INVITATION_SECRET!),
      "content-type": "application/json",
    };
    const provider = await fetch(`${config.base}/auth/v1/invite?redirect_to=${redirect}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ email: address }),
      signal: AbortSignal.timeout(15000),
    });
    if (provider.status === 401 || provider.status === 403)
      fail(
        502,
        "Email invitations are set up with a key Supabase rejected, so no invitation was sent. Save the Supabase project's server-side admin key as SERAMET_SUPABASE_INVITATION_SECRET.",
      );
    let subject: string;
    if (provider.status === 422) {
      // Supabase only invites new addresses. Someone invited before already has an account
      // there, so they get a sign-in link to it instead; the same link opens "Choose your PIN".
      const earlier = await db
        .prepare(
          "SELECT provider_subject FROM employee_account_invitations WHERE email=? AND provider_subject IS NOT NULL ORDER BY created_at DESC LIMIT 1",
        )
        .bind(address)
        .first<{ provider_subject: string }>();
      if (!earlier)
        fail(
          409,
          "This email already has a sign-in account that Seramet didn't create, so no invitation was sent. Use a different email for this employee.",
        );
      const link = await fetch(`${config.base}/auth/v1/otp?redirect_to=${redirect}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ email: address, create_user: false }),
        signal: AbortSignal.timeout(15000),
      });
      if (link.status === 429)
        fail(
          429,
          "An email went to this address less than a minute ago. Wait a minute, then send the invitation again.",
        );
      if (!link.ok)
        fail(
          502,
          `Supabase didn't send the invitation email (error ${link.status}). Try again shortly.`,
        );
      subject = earlier.provider_subject;
    } else {
      if (!provider.ok)
        fail(
          502,
          `Supabase didn't send the invitation email (error ${provider.status}). Try again shortly.`,
        );
      const user = (await provider.json()) as { id?: string; email?: string };
      if (!user.id || user.email?.toLowerCase() !== address)
        fail(502, "The invitation response could not be verified.");
      subject = user.id;
    }
    const result = await db.batch([
      db
        .prepare(
          "UPDATE employee_account_invitations SET provider_subject=?,status='PENDING' WHERE tenant_id=? AND id=? AND status='PREPARING'",
        )
        .bind(subject, actor.tenantId, id),
      db
        .prepare(
          "INSERT INTO staff_access_events(tenant_id,id,entity_type,entity_id,version,actor_id,branch_id,event_type,at,details_json) SELECT ?,?,'INVITATION',?,1,?,?,'INVITATION_PROVIDER_ACCEPTED',?,'{}' WHERE EXISTS(SELECT 1 FROM employee_account_invitations WHERE tenant_id=? AND id=? AND status='PENDING')",
        )
        .bind(
          actor.tenantId,
          crypto.randomUUID(),
          id,
          actor.id,
          employee.primary_branch_id,
          new Date().toISOString(),
          actor.tenantId,
          id,
        ),
    ]);
    if (result[0]?.meta?.changes !== 1) fail(409, "Invitation was revoked while being prepared.");
    return response({ ok: true, id, status: "PENDING", providerAccepted: true }, 202);
  } catch (error) {
    // The provider may have sent the message before a timeout. Never automatically resend.
    await db
      .prepare(
        "UPDATE employee_account_invitations SET status='FAILED' WHERE tenant_id=? AND id=? AND status='PREPARING'",
      )
      .bind(actor.tenantId, id)
      .run();
    if (error instanceof SerametHttpError) throw error;
    fail(
      503,
      "Invitation delivery is unconfirmed. Review its status before issuing another invitation.",
    );
  }
}
export async function acceptEmployeeInvitation(request: Request, env: SerametEnv) {
  const body = z
    .object({
      invitationId: z.string().uuid(),
      accessToken: z.string().min(20).max(20000),
      pin: z.string().regex(/^\d{4}(?:\d{2})?$/),
      pinConfirmation: z.string().regex(/^\d{4}(?:\d{2})?$/),
    })
    .strict()
    .safeParse(await request.json().catch(() => null));
  if (!body.success) fail(400, "Enter the same 6-digit PIN in both boxes.");
  // Fails early when invitations aren't configured on this server.
  setup(env);
  const db = env.SERAMET_DB!;
  const identity = await verifyExternalIdentity(body.data.accessToken, env).catch(() =>
    fail(401, "The invitation verification has expired. Request a new invitation."),
  );
  if (!identity.emailVerified || !identity.email)
    fail(403, "Verify your invitation email before activating staff access.");
  const record = await db
    .prepare(
      `SELECT i.*,u.email current_email,p.branch_id,u.active,u.employment_status,u.effective_from,u.effective_until
    FROM employee_account_invitations i JOIN users u ON u.tenant_id=i.tenant_id AND u.id=i.user_id JOIN user_primary_branches p ON p.tenant_id=u.tenant_id AND p.user_id=u.id WHERE i.id=?`,
    )
    .bind(body.data.invitationId)
    .first<{
      tenant_id: string;
      id: string;
      user_id: string;
      branch_id: string;
      provider_subject: string;
      status: string;
      email: string;
      current_email: string;
      active: number;
      employment_status: string;
      expires_at: string;
      effective_from: string | null;
      effective_until: string | null;
      branches_json: string;
    }>();
  const now = new Date().toISOString();
  if (
    !record ||
    identity.subject !== record.provider_subject ||
    identity.email.toLowerCase() !== record.email ||
    record.current_email?.toLowerCase() !== record.email ||
    !record.active ||
    record.employment_status !== "ACTIVE" ||
    (record.effective_from && record.effective_from > now) ||
    (record.effective_until && record.effective_until <= now)
  )
    fail(403, "This invitation does not authorize this employee account.");
  if (record.status === "ACCEPTED") return response({ ok: true, pinSet: true, repeated: true });
  const assignments = await db
    .prepare(
      "SELECT branch_id FROM user_branches WHERE tenant_id=? AND user_id=? ORDER BY branch_id",
    )
    .bind(record.tenant_id, record.user_id)
    .all<{ branch_id: string }>();
  if (
    record.branches_json !==
    JSON.stringify({
      primary: record.branch_id,
      assigned: (assignments.results ?? []).map((row) => row.branch_id),
    })
  )
    fail(
      409,
      "Employee branch assignments changed. Ask an administrator to review the invitation.",
    );
  if (record.status !== "PENDING" || record.expires_at <= now)
    fail(409, "This invitation is unavailable or expired. Ask an administrator to review it.");
  await new DatabaseRateLimiter(db).consume(`invite-accept:${record.id}`, {
    bucket: "staff-invite-accept",
    limit: 5,
    windowSeconds: 900,
  });
  const claimed = await db
    .prepare(
      "UPDATE employee_account_invitations SET status='ACCEPTING' WHERE tenant_id=? AND id=? AND status='PENDING' AND expires_at>?",
    )
    .bind(record.tenant_id, record.id, now)
    .run();
  if (claimed.meta?.changes !== 1)
    fail(409, "Another activation is in progress. Sign in or ask an administrator to review it.");
  try {
    // Staff sign in at the POS with a PIN; only the account owner uses a password. The
    // verified invitation email proves who is choosing the PIN.
    const accepted = {
      clause:
        "EXISTS(SELECT 1 FROM employee_account_invitations WHERE tenant_id=? AND id=? AND status='ACCEPTED')",
      values: [record.tenant_id, record.id],
    };
    const pinStatements = await new PosIdentityService(db).invitationPinStatements(
      record.tenant_id,
      record.user_id,
      body.data.pin,
      body.data.pinConfirmation,
      accepted,
    );
    // A concurrent revocation leaves the row unaccepted, so no PIN statement applies.
    const result = await db.batch([
      db
        .prepare(
          "UPDATE employee_account_invitations SET status='ACCEPTED',accepted_at=? WHERE tenant_id=? AND id=? AND status='ACCEPTING'",
        )
        .bind(now, record.tenant_id, record.id),
      ...pinStatements,
      db
        .prepare(
          "INSERT INTO staff_access_events(tenant_id,id,entity_type,entity_id,version,actor_id,branch_id,event_type,at,details_json) SELECT ?,?,'INVITATION',?,2,?,?,'INVITATION_ACCEPTED',?,'{\"credential\":\"PIN\"}' WHERE EXISTS(SELECT 1 FROM employee_account_invitations WHERE tenant_id=? AND id=? AND status='ACCEPTED')",
        )
        .bind(
          record.tenant_id,
          crypto.randomUUID(),
          record.id,
          record.user_id,
          record.branch_id,
          now,
          record.tenant_id,
          record.id,
        ),
    ]);
    if (result[0]?.meta?.changes !== 1)
      fail(409, "Invitation was revoked before activation completed.");
    // Tills download PIN verifiers again only when the configuration revision moves.
    await invalidateAuthoritativeConfiguration(db, record.tenant_id).catch(() => undefined);
  } catch (error) {
    await db
      .prepare(
        "UPDATE employee_account_invitations SET status='FAILED' WHERE tenant_id=? AND id=? AND status='ACCEPTING'",
      )
      .bind(record.tenant_id, record.id)
      .run();
    if (error instanceof SerametHttpError) throw error;
    fail(
      503,
      "Your PIN wasn't confirmed. Open the invitation link again or ask your manager to send a new one.",
    );
  }
  return response({ ok: true, pinSet: true });
}
export async function revokeEmployeeInvitation(
  env: SerametEnv,
  actor: ServerActor,
  userId: string,
) {
  requireFullAuthentication(actor);
  if (
    !actor.permissions.includes(permissions.usersManage) ||
    !actor.permissions.includes(permissions.employeeCredentialsManage)
  )
    fail(403, "Employee administration permission is required.");
  const employee = await env
    .SERAMET_DB!.prepare(
      "SELECT branch_id primary_branch_id FROM user_primary_branches WHERE tenant_id=? AND user_id=?",
    )
    .bind(actor.tenantId, userId)
    .first<{ primary_branch_id: string }>();
  if (!employee) fail(404, "Employee not found.");
  authorizeBranchRead(actor, actor.tenantId, employee.primary_branch_id);
  const records = await env
    .SERAMET_DB!.prepare(
      "SELECT id FROM employee_account_invitations WHERE tenant_id=? AND user_id=? AND status IN ('PREPARING','PENDING','ACCEPTING','FAILED')",
    )
    .bind(actor.tenantId, userId)
    .all<{ id: string }>();
  await env.SERAMET_DB!.batch([
    env
      .SERAMET_DB!.prepare(
        "UPDATE employee_account_invitations SET status='REVOKED' WHERE tenant_id=? AND user_id=? AND status IN ('PREPARING','PENDING','ACCEPTING','FAILED')",
      )
      .bind(actor.tenantId, userId),
    ...(records.results ?? []).map((row) =>
      env
        .SERAMET_DB!.prepare(
          "INSERT INTO staff_access_events(tenant_id,id,entity_type,entity_id,version,actor_id,branch_id,event_type,at,details_json) VALUES(?,?,'INVITATION',?,4,?,?,'INVITATION_REVOKED',?,'{}') ON CONFLICT DO NOTHING",
        )
        .bind(
          actor.tenantId,
          crypto.randomUUID(),
          row.id,
          actor.id,
          employee.primary_branch_id,
          new Date().toISOString(),
        ),
    ),
  ]);
  return response({ ok: true });
}

export async function employeeInvitationStatus(
  env: SerametEnv,
  actor: ServerActor,
  userId: string,
) {
  requireFullAuthentication(actor);
  if (
    !actor.permissions.includes(permissions.usersManage) ||
    !actor.permissions.includes(permissions.employeeCredentialsManage)
  )
    fail(403, "Employee administration permission is required.");
  const primary = await env
    .SERAMET_DB!.prepare(
      "SELECT branch_id FROM user_primary_branches WHERE tenant_id=? AND user_id=?",
    )
    .bind(actor.tenantId, userId)
    .first<{ branch_id: string }>();
  if (!primary) fail(404, "Employee branch assignment not found.");
  authorizeBranchRead(actor, actor.tenantId, primary.branch_id);
  const invitation = await env
    .SERAMET_DB!.prepare(
      "SELECT status,created_at createdAt,expires_at expiresAt,accepted_at acceptedAt FROM employee_account_invitations WHERE tenant_id=? AND user_id=? ORDER BY created_at DESC LIMIT 1",
    )
    .bind(actor.tenantId, userId)
    .first<{ status: string; expiresAt: string }>();
  return response({
    ok: true,
    status: invitation?.status ?? "NONE",
    invitation: invitation ?? null,
    expired: !!invitation && invitation.expiresAt <= new Date().toISOString(),
  });
}
