/**
 * Activates a branch with a one-time code emailed to the restaurant (replaces go-live and the
 * platform administrator's per-branch step). The right code makes the branch active and lets it
 * connect a PC that keeps a copy. It never moves sales: those stay behind the deployment stages
 * and the runtime's production lock (docs/hybrid/phase-6/PROGRESSIVE_DEPLOYMENT.md).
 */
import {
  authenticateSerametRequest,
  SerametHttpError,
  type SerametEnv,
  type ServerActor,
} from "@/lib/seramet-auth";
import type { D1Database } from "@/server/database/d1";
import { permissions } from "@/platform/permissions";
import { branchActivationEmail, emailContext } from "@/server/email/templates";
import { sendCodeEmail, TransactionalEmailError } from "@/server/transactional-email";
import { allowBranchSync, branchSyncState } from "@/server/hybrid-rollout-api";

const path = "/api/seramet/branches/activation";
const noStore = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
/** The hybrid. prefix keeps the record out of the editable feature flags. */
const keyFor = (branchId: string) => `hybrid.activation.v1:${branchId}`;
/** No look-alike characters: the code is read from an email and typed. */
const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const codeLength = 8;
const expiresInMinutes = 30;
const maximumAttempts = 5;
const maximumSendsPerDay = 5;
const resendAfterMs = 60_000;

type Challenge = {
  salt: string;
  hash: string;
  sentTo: string;
  expiresAt: string;
  attempts: number;
  /** Recent send times, for the daily limit. */
  sends: string[];
};

function newCode() {
  let code = "";
  while (code.length < codeLength)
    for (const byte of crypto.getRandomValues(new Uint8Array(codeLength)))
      // Values past the last whole multiple are dropped, so every character is equally likely.
      if (byte < alphabet.length * 8 && code.length < codeLength)
        code += alphabet[byte % alphabet.length];
  return code;
}

async function digest(salt: string, branchId: string, code: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${salt}:${branchId}:${code}`),
  );
  return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

export function maskEmail(email: string) {
  const [name = "", domain = ""] = email.split("@");
  return `${name.slice(0, 1)}${"*".repeat(Math.max(2, Math.min(6, name.length - 1)))}@${domain}`;
}

async function readChallenge(db: D1Database, actor: ServerActor) {
  const row = await db
    .prepare("SELECT configuration_json AS raw FROM feature_flags WHERE tenant_id=? AND key=?")
    .bind(actor.tenantId, keyFor(actor.branchId!))
    .first<{ raw: string }>();
  if (!row) return { raw: null, challenge: null };
  try {
    return { raw: row.raw, challenge: JSON.parse(row.raw) as Challenge };
  } catch {
    return { raw: row.raw, challenge: null };
  }
}

/** Compare-and-set, so two requests can't both use one code or skip the attempt limit. */
async function writeChallenge(
  db: D1Database,
  actor: ServerActor,
  previous: string | null,
  next: Challenge,
) {
  const stamp = new Date().toISOString();
  const key = keyFor(actor.branchId!);
  const result =
    previous === null
      ? await db
          .prepare(
            `INSERT INTO feature_flags (tenant_id,key,enabled,configuration_json,updated_by,updated_at)
             VALUES (?,?,0,?,?,?) ON CONFLICT(tenant_id,key) DO NOTHING`,
          )
          .bind(actor.tenantId, key, JSON.stringify(next), actor.id, stamp)
          .run()
      : await db
          .prepare(
            `UPDATE feature_flags SET configuration_json=?,updated_by=?,updated_at=?
             WHERE tenant_id=? AND key=? AND configuration_json=?`,
          )
          .bind(JSON.stringify(next), actor.id, stamp, actor.tenantId, key, previous)
          .run();
  if (result.meta?.changes !== 1)
    throw new SerametHttpError(409, "Another activation request is running. Try again.");
}

async function audit(db: D1Database, actor: ServerActor, action: string, metadata: object) {
  await db
    .prepare(
      `INSERT INTO audit_events (tenant_id,id,branch_id,actor_id,device_id,action,entity_type,entity_id,reason,correlation_id,session_id,metadata_json,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      actor.tenantId,
      crypto.randomUUID(),
      actor.branchId,
      actor.id,
      null,
      action,
      "BRANCH",
      actor.branchId,
      null,
      crypto.randomUUID(),
      actor.sessionId ?? null,
      JSON.stringify(metadata),
      new Date().toISOString(),
    )
    .run();
}

async function branchFacts(db: D1Database, actor: ServerActor) {
  const row = await db
    .prepare(
      `SELECT b.name, b.lifecycle_state AS lifecycle, b.is_bootstrap AS first_branch,
              t.trading_name AS business, p.contact_json AS contact, u.email AS owner_email,
              w.status AS onboarding
       FROM branches b
       JOIN tenants t ON t.id=b.tenant_id AND t.active=1
       LEFT JOIN tenant_onboarding_profiles p ON p.tenant_id=b.tenant_id
       LEFT JOIN users u ON u.tenant_id=p.tenant_id AND u.id=p.created_by AND u.active=1
       LEFT JOIN onboarding_wizard_progress w ON w.tenant_id=b.tenant_id
       WHERE b.tenant_id=? AND b.id=? AND b.active=1`,
    )
    .bind(actor.tenantId, actor.branchId)
    .first<{
      name: string;
      lifecycle: string;
      first_branch: number;
      business: string;
      contact: string | null;
      owner_email: string | null;
      onboarding: string | null;
    }>();
  if (!row || !["DRAFT", "CONFIGURING", "ACTIVE"].includes(row.lifecycle))
    throw new SerametHttpError(403, "This branch can't be activated");
  let contactEmail: unknown;
  try {
    contactEmail = (JSON.parse(row.contact ?? "{}") as Record<string, unknown> | null)?.["email"];
  } catch {
    contactEmail = undefined;
  }
  const valid = (value: unknown): value is string =>
    typeof value === "string" && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
  return {
    name: row.name,
    business: row.business,
    lifecycle: row.lifecycle,
    /** The restaurant's saved address, else the owner's sign-in. Never one typed with the request. */
    email: valid(contactEmail) ? contactEmail : valid(row.owner_email) ? row.owner_email : null,
    onboarded: Number(row.first_branch) !== 1 || row.onboarding !== "IN_PROGRESS",
  };
}

export async function sendActivationCode(env: SerametEnv, actor: ServerActor) {
  const db = env.SERAMET_DB!;
  const branch = await branchFacts(db, actor);
  if (!branch.onboarded) throw new SerametHttpError(409, "Finish setting up the restaurant first.");
  if (!branch.email)
    throw new SerametHttpError(409, "Add the restaurant's email in Business details first.");
  const { raw, challenge } = await readChallenge(db, actor);
  const now = Date.now();
  const sends = (challenge?.sends ?? []).filter((at) => Date.parse(at) > now - 86_400_000);
  if (sends.some((at) => Date.parse(at) > now - resendAfterMs))
    throw new SerametHttpError(429, "A code was just sent. Wait a minute before asking again.");
  if (sends.length >= maximumSendsPerDay)
    throw new SerametHttpError(429, "Too many codes were sent today. Try again tomorrow.");
  const code = newCode();
  const salt = crypto.randomUUID();
  await writeChallenge(db, actor, raw, {
    salt,
    hash: await digest(salt, actor.branchId!, code),
    sentTo: maskEmail(branch.email),
    expiresAt: new Date(now + expiresInMinutes * 60_000).toISOString(),
    attempts: 0,
    sends: [...sends, new Date(now).toISOString()],
  });
  try {
    await sendCodeEmail(env, actor.tenantId, {
      to: { email: branch.email },
      ...branchActivationEmail(
        { businessName: branch.business, branchName: branch.name, code, expiresInMinutes },
        emailContext(env),
      ),
    });
  } catch (error) {
    if (!(error instanceof TransactionalEmailError)) throw error;
    throw new SerametHttpError(502, "The code couldn't be emailed. Try again in a minute.");
  }
  await audit(db, actor, "BRANCH_ACTIVATION_CODE_SENT", { sentTo: maskEmail(branch.email) });
  return { sentTo: maskEmail(branch.email), expiresInMinutes };
}

async function confirm(env: SerametEnv, actor: ServerActor, typed: string) {
  const db = env.SERAMET_DB!;
  if (!db.transaction) throw new SerametHttpError(503, "Transactional storage unavailable");
  const { raw, challenge } = await readChallenge(db, actor);
  if (!challenge?.hash || Date.parse(challenge.expiresAt) <= Date.now())
    throw new SerametHttpError(410, "That code has expired. Send a new one.");
  if (challenge.attempts >= maximumAttempts)
    throw new SerametHttpError(429, "Too many wrong codes. Send a new one.");
  const code = typed.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if ((await digest(challenge.salt, actor.branchId!, code)) !== challenge.hash) {
    // Written on its own, so a wrong code always counts.
    await writeChallenge(db, actor, raw, { ...challenge, attempts: challenge.attempts + 1 });
    throw new SerametHttpError(400, "That code isn't right. Check the email and try again.");
  }
  await db.transaction(async (tx) => {
    const branch = await branchFacts(tx, actor);
    if (!branch.onboarded)
      throw new SerametHttpError(409, "Finish setting up the restaurant first.");
    await writeChallenge(tx, actor, raw, { ...challenge, hash: "" });
    await tx
      .prepare(
        `UPDATE branches SET lifecycle_state='ACTIVE',version=version+1
         WHERE tenant_id=? AND id=? AND lifecycle_state IN ('DRAFT','CONFIGURING')`,
      )
      .bind(actor.tenantId, actor.branchId)
      .run();
    await allowBranchSync(tx, actor, actor.branchId!);
    await audit(tx, actor, "BRANCH_ACTIVATED", { previous: branch.lifecycle });
  });
}

export async function handleBranchActivationApi(request: Request, env: SerametEnv) {
  const url = new URL(request.url);
  if (url.pathname !== path && !url.pathname.startsWith(`${path}/`)) return null;
  if (!env.SERAMET_DB) throw new SerametHttpError(503, "Activation storage unavailable");
  const db = env.SERAMET_DB;
  const actor = await authenticateSerametRequest(request, env);
  if (
    actor.authLevel !== "FULL" ||
    actor.credentialChangeRequired ||
    !actor.permissions.includes(permissions.deviceActivate)
  )
    throw new SerametHttpError(403, "You don't have permission to activate a branch");
  if (!actor.branchId || !actor.assignedBranchIds.includes(actor.branchId))
    throw new SerametHttpError(403, "Choose one branch first");

  if (url.pathname === path && request.method === "GET") {
    const branch = await branchFacts(db, actor);
    const { challenge } = await readChallenge(db, actor);
    const pending =
      Boolean(challenge?.hash) &&
      challenge!.attempts < maximumAttempts &&
      Date.parse(challenge!.expiresAt) > Date.now();
    return Response.json(
      {
        ok: true,
        branchId: actor.branchId,
        activated:
          branch.lifecycle === "ACTIVE" &&
          (await branchSyncState(db, actor.tenantId, actor.branchId)),
        onboarded: branch.onboarded,
        email: branch.email ? maskEmail(branch.email) : null,
        codeSentTo: pending ? challenge!.sentTo : null,
      },
      { headers: noStore },
    );
  }
  if (request.method !== "POST") throw new SerametHttpError(405, "Method not allowed");
  if (url.pathname === `${path}/send`)
    return Response.json(
      { ok: true, ...(await sendActivationCode(env, actor)) },
      { headers: noStore },
    );
  if (url.pathname === `${path}/confirm`) {
    const body = (await request.json().catch(() => null)) as { code?: unknown } | null;
    if (typeof body?.code !== "string" || body.code.length > 40)
      throw new SerametHttpError(400, "Enter the code from the email");
    await confirm(env, actor, body.code);
    return Response.json({ ok: true, activated: true }, { headers: noStore });
  }
  return null;
}
