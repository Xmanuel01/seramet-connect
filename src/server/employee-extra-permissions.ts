import type { ServerActor } from "@/lib/seramet-auth";
import {
  personalRoleCode,
  personalRoleId,
  personalRoleName,
  personalRoleSql,
} from "@/platform/personal-access";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { advancedOnlyPermissions } from "@/platform/role-access-catalogue";
import type { PermissionCode } from "@/platform/types";
import type { D1Database, D1PreparedStatement } from "@/server/database/d1";
import { ServerOperationError } from "@/server/errors";

export type EmployeeAccess = {
  employeeId: string;
  /** From the person's job role; changed in Settings or by giving them another role. */
  rolePermissions: string[];
  /** Given to this person alone. */
  extraPermissions: string[];
};

const CHANGED =
  "Someone else changed this person's access since you opened it. Open it again, then make your change.";

const refuse = (status: 400 | 403 | 404 | 409, message: string): never => {
  throw new ServerOperationError(
    status === 403 ? "PERMISSION_DENIED" : status === 409 ? "CONFLICT" : "VALIDATION_FAILED",
    status,
    message,
  );
};

/** What one employee can do, split into their role's permissions and their own extras. */
export async function employeeAccess(
  db: D1Database,
  actor: ServerActor,
  userId: string,
): Promise<EmployeeAccess> {
  if (actor.authLevel !== "FULL") refuse(403, "Sign in with your password to change access");
  if (
    !actor.permissions.includes(permissions.usersManage) ||
    !actor.permissions.includes(permissions.settingsRoleManage)
  )
    refuse(403, "You need permission to manage staff and roles to change someone's access");
  if (actor.id === userId) refuse(403, "You can't change your own access");
  const [person, branches, held] = await Promise.all([
    db
      .prepare(
        `SELECT u.employment_status,
                CASE WHEN EXISTS (SELECT 1 FROM account_owners o WHERE o.tenant_id=u.tenant_id
                  AND o.user_id=u.id AND o.status='ACTIVE') THEN 1 ELSE 0 END AS owner
         FROM users u WHERE u.tenant_id=? AND u.id=?`,
      )
      .bind(actor.tenantId, userId)
      .first<{ employment_status: string; owner: number }>(),
    db
      .prepare(
        `SELECT branch_id FROM user_branches WHERE tenant_id=? AND user_id=?
         UNION SELECT branch_id FROM user_primary_branches WHERE tenant_id=? AND user_id=?`,
      )
      .bind(actor.tenantId, userId, actor.tenantId, userId)
      .all<{ branch_id: string }>(),
    db
      .prepare(
        `SELECT DISTINCT rp.permission_code,CASE WHEN ${personalRoleSql} THEN 1 ELSE 0 END AS extra
         FROM user_roles ur
         JOIN roles r ON r.tenant_id=ur.tenant_id AND r.id=ur.role_id AND r.active=1
         JOIN role_permissions rp ON rp.tenant_id=ur.tenant_id AND rp.role_id=ur.role_id
         WHERE ur.tenant_id=? AND ur.user_id=? ORDER BY rp.permission_code`,
      )
      .bind(actor.tenantId, userId)
      .all<{ permission_code: string; extra: number }>(),
  ]);
  if (!person) return refuse(404, "Employee was not found");
  if (Number(person.owner) === 1) refuse(403, "The account owner already has full access");
  if (person.employment_status === "TERMINATED") refuse(409, "This employee has left");
  const branchIds = (branches.results ?? []).map((row) => row.branch_id);
  if (
    actor.branchScope.type !== "ALL" &&
    (!branchIds.length || branchIds.some((id) => !actor.assignedBranchIds.includes(id)))
  )
    refuse(403, "Employee branch is outside your authority");
  const rows = held.results ?? [];
  // Nobody edits someone whose access goes beyond their own.
  if (rows.some((row) => !actor.permissions.includes(row.permission_code)))
    refuse(403, "This employee has access beyond yours");
  const codes = (extra: number) =>
    rows.filter((row) => Number(row.extra) === extra).map((row) => row.permission_code);
  return { employeeId: userId, rolePermissions: codes(0), extraPermissions: codes(1) };
}

/** Replaces one employee's extra permissions. An empty list takes them all away. */
export async function setEmployeeExtraPermissions(
  db: D1Database,
  actor: ServerActor,
  userId: string,
  input: { permissions: string[]; basePermissions: string[]; reason: string },
): Promise<EmployeeAccess> {
  const roleId = personalRoleId(userId);
  // Read before the access itself: a change saved in between then fails on its audit id below.
  const saved = await db
    .prepare("SELECT payload_json FROM roles WHERE tenant_id=? AND id=?")
    .bind(actor.tenantId, roleId)
    .first<{ payload_json: string }>();
  const version = saved
    ? Number((JSON.parse(saved.payload_json) as { version?: number }).version)
    : 0;
  const current = await employeeAccess(db, actor, userId);
  const known = new Set<string>(allPermissionCodes);
  const blocked = new Set<string>(advancedOnlyPermissions);
  const before = new Set(current.extraPermissions);
  if (
    new Set(input.basePermissions).size !== before.size ||
    input.basePermissions.some((code) => !before.has(code))
  )
    refuse(409, CHANGED);
  // What the role already gives is not an extra.
  const fromRole = new Set(current.rolePermissions);
  const next = [...new Set(input.permissions)].filter((code) => !fromRole.has(code)).sort();
  if (next.some((code) => !known.has(code))) refuse(400, "Unknown permission");
  const added = next.filter((code) => !before.has(code));
  const removed = [...before].filter((code) => !next.includes(code));
  if (added.some((code) => blocked.has(code as PermissionCode)))
    refuse(403, "This permission can't be given to one person");
  if (added.some((code) => !actor.permissions.includes(code)))
    refuse(403, "You can't give access you don't have yourself");
  if (!added.length && !removed.length) return current;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO roles (tenant_id,id,code,name,active,payload_json) VALUES (?,?,?,?,?,?)
         ON CONFLICT(tenant_id,id) DO UPDATE SET active=excluded.active,
           payload_json=excluded.payload_json`,
      )
      .bind(
        actor.tenantId,
        roleId,
        personalRoleCode(userId),
        personalRoleName,
        next.length ? 1 : 0,
        JSON.stringify({ personalFor: userId, version: version + 1 }),
      ),
    ...removed.map((code) =>
      db
        .prepare(
          "DELETE FROM role_permissions WHERE tenant_id=? AND role_id=? AND permission_code=?",
        )
        .bind(actor.tenantId, roleId, code),
    ),
    ...added.map((code) =>
      db
        .prepare(
          "INSERT INTO role_permissions (tenant_id,role_id,permission_code) VALUES (?,?,?) ON CONFLICT DO NOTHING",
        )
        .bind(actor.tenantId, roleId, code),
    ),
    next.length
      ? db
          .prepare(
            "INSERT INTO user_roles (tenant_id,user_id,role_id) VALUES (?,?,?) ON CONFLICT DO NOTHING",
          )
          .bind(actor.tenantId, userId, roleId)
      : db
          .prepare("DELETE FROM user_roles WHERE tenant_id=? AND user_id=? AND role_id=?")
          .bind(actor.tenantId, userId, roleId),
    db
      .prepare(
        `INSERT INTO audit_events
          (tenant_id,id,branch_id,actor_id,device_id,action,entity_type,entity_id,reason,
           correlation_id,session_id,metadata_json,created_at)
         VALUES (?,?,?,?,?,'EMPLOYEE_EXTRA_PERMISSIONS_CHANGED','USER',?,?,?,?,?,?)`,
      )
      .bind(
        actor.tenantId,
        // One change per version: of two saved at once, the second is refused, not merged.
        `EXTRA-PERMISSIONS:${userId}:${version + 1}`,
        actor.branchId ?? null,
        actor.id,
        actor.deviceId ?? null,
        userId,
        input.reason,
        crypto.randomUUID(),
        actor.sessionId ?? null,
        JSON.stringify({ added, removed }),
        new Date().toISOString(),
      ),
  ];
  try {
    await db.batch(statements);
  } catch (error) {
    if (
      (error as { code?: string } | null)?.code === "23505" ||
      (error instanceof Error && /UNIQUE constraint failed/.test(error.message))
    )
      refuse(409, CHANGED);
    throw error;
  }
  return { ...current, extraPermissions: next };
}
